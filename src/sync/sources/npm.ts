import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { type Places, placePaths } from "fleethosts/places";
import { guardedFetch, parseNpmSpec, registryUrl } from "../../io/index.ts";
import { copyCached } from "../../io/fs.ts";
import { type NpmRelease, cachedNpm, resolveNpm, unpackNpm } from "../../io/npm.ts";
import type { NpmSource } from "../plan.ts";
import { teamUrlProblem } from "../teamurl.ts";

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
 * Looks up the versions of npm sources, up to four at a time, so packages of a slow registry are
 * not waited for one by one. Lookups write nothing: `fetch` downloads a tarball when its source's
 * turn comes, so the cache changes in source order and one tarball is in memory. Sources share
 * what succeeded. After a failure the next source asks again, as one dropped connection would
 * otherwise fail them all.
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

  const queue: (() => Promise<void>)[] = [];
  const active = new Set<Promise<void>>();
  const start = () => {
    while (active.size < 4) {
      const job = queue.shift();
      if (!job) break;
      const done = job().finally(() => {
        active.delete(done);
        start();
      });
      active.add(done);
    }
  };
  const lookups = new Map<string, Promise<NpmRelease>>();
  const lookUp = (source: NpmSource, urgent: boolean) => {
    const { promise, resolve, reject } = Promise.withResolvers<NpmRelease>();
    // A failure is its source's to report, when its turn comes.
    promise.catch(() => {});
    lookups.set(requestKey(source), promise);
    const job = () =>
      resolveNpm(source.npm, source.registry, cache, request(source)).then(resolve, reject);
    if (urgent) queue.unshift(job);
    else queue.push(job);
    start();
    return promise;
  };
  for (const source of sources)
    if (!lookups.has(requestKey(source)) && !held(source, source.npm)) void lookUp(source, false);

  return {
    fetch: async (source: NpmSource) => {
      await borrow(source, source.npm);
      // An earlier source may have unpacked this version since its lookup started, or failed.
      const cached = cachedNpm(source.npm, source.registry, cache);
      if (cached) return cached;
      const key = requestKey(source);
      try {
        const release = await (lookups.get(key) ?? lookUp(source, true));
        await borrow(source, `${release.name}@${release.version}`);
        return await unpackNpm(places, release, source.registry, request(source));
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
