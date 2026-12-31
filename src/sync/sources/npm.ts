import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { type Places, placePaths } from "fleethosts/places";
import { guardedFetch, parseNpmSpec, registryUrl } from "../../io/index.ts";
import { copyCached } from "../../io/fs.ts";
import { type NpmRelease, cachedNpm, downloadNpm, resolveNpm, unpackNpm } from "../../io/npm.ts";
import { expireAfter } from "../../io/patience.ts";
import type { NpmSource } from "../plan.ts";
import { teamUrlProblem } from "../teamurl.ts";
import { HELD_LIMIT } from "./indexes.ts";

// The npm packages of one sync, each asked for until one request succeeds.

/** A registry a team manifest names, and where it sends the tarball, are on another machine. */
const guarded = (source: NpmSource) => source.via !== undefined && source.registry !== undefined;

/** Sources with one key send the same requests, with the same token and under the same URL rules. */
function requestKey(source: NpmSource) {
  const { name, want } = parseNpmSpec(source.npm);
  return JSON.stringify([
    name,
    want,
    registryUrl(source.registry),
    source.sendToken,
    guarded(source),
  ]);
}

/**
 * How long a tarball may keep arriving before its source's turn. On a link slower than that,
 * downloads that share it could each pass their deadline, so the rest wait for their turns.
 */
const AHEAD_MS = 5000;

/** One request, or a lookup's few. */
interface Job {
  /** The place of its source in the plan: the source whose turn it is goes first. */
  turn: number;
  /** A tarball whose source's turn has not come. */
  ahead: boolean;
  run: () => Promise<void>;
}

/**
 * Looks up the versions of npm sources and downloads their tarballs, up to four requests at a time,
 * so packages of a slow registry are not waited for one by one. Tarballs wait in memory: `fetch`
 * unpacks one when its source's turn comes, so the cache changes in source order. Sources share
 * the lookups that succeeded. After a failure the next source asks again, as one dropped
 * connection would otherwise fail them all.
 */
export function prefetchNpmSources(
  places: Places,
  sources: readonly NpmSource[],
  cacheDir: string,
  signal: AbortSignal,
) {
  const controller = new AbortController();
  const stop = AbortSignal.any([signal, controller.signal]);
  const request = (source: NpmSource) => ({
    sendToken: source.sendToken,
    signal: stop,
    ...(guarded(source) ? { fetch: guardedFetch(teamUrlProblem) } : {}),
  });
  const cache = join(cacheDir, "npm");
  // For a dry run, whose cache starts empty; a real sync's `cacheDir` is this one.
  const kept = join(placePaths(places).cache(), "npm");
  /** The version `spec` names in the real cache, where a guarded source's URLs went unchecked. */
  const held = (source: NpmSource, spec: string) => {
    if (guarded(source)) return undefined;
    try {
      return cachedNpm(spec, source.registry, kept)?.dir;
    } catch {
      // A spec that names no package is its source's to report, when its turn comes.
      return undefined;
    }
  };
  const borrow = async (source: NpmSource, spec: string) => {
    const from = held(source, spec);
    if (from === undefined) return;
    const to = join(cache, relative(kept, from));
    if (!existsSync(to)) await copyCached(from, to);
  };

  const queue: Job[] = [];
  const active = new Set<Promise<void>>();
  let heldBytes = 0;
  let slow = false;
  const start = () => {
    while (active.size < 4) {
      const next = queue.findIndex(({ ahead }) => !ahead || (!slow && heldBytes < HELD_LIMIT));
      const [job] = next === -1 ? [] : queue.splice(next, 1);
      if (!job) break;
      const done = job.run().finally(() => {
        active.delete(done);
        start();
      });
      active.add(done);
    }
  };
  const send = <T>(source: NpmSource, ahead: boolean, work: () => Promise<T>) => {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    // A failure is its source's to report, when its turn comes.
    promise.catch(() => {});
    const job: Job = {
      turn: sources.indexOf(source),
      ahead,
      run: () => work().then(resolve, reject),
    };
    queue.push(job);
    queue.sort((a, b) => a.turn - b.turn);
    start();
    return { job, promise };
  };

  const tarballs = new Map<NpmSource, () => Promise<Uint8Array<ArrayBuffer> | undefined>>();
  const downloadAhead = (source: NpmSource, release: NpmRelease) => {
    const { dist, dir, name, version } = release;
    if (!dist || existsSync(dir) || held(source, `${name}@${version}`)) return;
    const dropped = new AbortController();
    let received = 0;
    let counted = 0;
    let stopTimer: (() => void) | undefined;
    const letGo = () => {
      job.ahead = false;
      stopTimer?.();
      heldBytes -= counted;
      counted = 0;
    };
    const drop = () => {
      letGo();
      dropped.abort();
    };
    const receive = (bytes: number, declared: number) => {
      if (!job.ahead) return;
      stopTimer ??= expireAfter(AHEAD_MS, () => {
        slow = true;
        drop();
      });
      received += bytes;
      const size = Math.max(received, declared);
      heldBytes += size - counted;
      counted = size;
      if (heldBytes > HELD_LIMIT) drop();
    };
    const { job, promise } = send(source, true, async () => {
      const { signal: cancel, ...rest } = request(source);
      const options = { ...rest, signal: AbortSignal.any([cancel, dropped.signal]) };
      try {
        const bytes = await downloadNpm(release, dist, source.registry, options, receive);
        return dropped.signal.aborted ? undefined : bytes;
      } catch (error) {
        letGo();
        if (dropped.signal.aborted) return undefined;
        throw error;
      } finally {
        stopTimer?.();
      }
    });
    tarballs.set(source, () => {
      tarballs.delete(source);
      letGo();
      start();
      return promise;
    });
  };

  const lookups = new Map<string, Promise<NpmRelease>>();
  const lookUp = (source: NpmSource, found?: (release: NpmRelease) => void) => {
    const { promise } = send(source, false, async () => {
      const release = await resolveNpm(source.npm, source.registry, cache, request(source));
      found?.(release);
      return release;
    });
    lookups.set(requestKey(source), promise);
    return promise;
  };
  const packages = new Set<string>();
  for (const source of sources) {
    // Two sources of one package can name one version, which only the first downloads.
    const name = `${registryUrl(source.registry)}/${parseNpmSpec(source.npm).name}`;
    const first = !packages.has(name);
    packages.add(name);
    if (!lookups.has(requestKey(source)) && !held(source, source.npm))
      void lookUp(source, first ? (release) => downloadAhead(source, release) : undefined);
  }

  return {
    fetch: async (source: NpmSource) => {
      await borrow(source, source.npm);
      // An earlier source may have unpacked this version since its lookup started, or failed.
      const cached = cachedNpm(source.npm, source.registry, cache);
      if (cached) return cached;
      const key = requestKey(source);
      try {
        const release = await (lookups.get(key) ?? lookUp(source));
        await borrow(source, `${release.name}@${release.version}`);
        const { dist } = release;
        if (!dist || existsSync(release.dir)) return release;
        const bytes =
          (await tarballs.get(source)?.()) ??
          (await send(source, false, () =>
            downloadNpm(release, dist, source.registry, request(source)),
          ).promise);
        unpackNpm(places, release, bytes);
        return release;
      } catch (error) {
        lookups.delete(key);
        throw error;
      }
    },
    async finish() {
      controller.abort();
      queue.length = 0;
      await Promise.all(active);
    },
  };
}
