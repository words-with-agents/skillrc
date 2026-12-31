import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { git, GitError, gitOut } from "fleethosts/exec";
import type { Places } from "fleethosts/places";
import { gitUrl, inside } from "../../io/index.ts";
import type { CloneSource, Source } from "../plan.ts";
import { cloneBeside, fetchUpstream, foldedPath, upstreamOf } from "./clone.ts";

// The network part of working clones, run together ahead of each source's turn.

/**
 * With the four fetches of git sources and the one in its turn, nine connections at most: sshd
 * starts to refuse at ten that have not logged in yet (`MaxStartups 10:30:100`).
 */
const TOGETHER = 4;

/** A failure after this long is a remote that stopped answering, not one that wanted a prompt. */
export const PROMPT_MS = 30_000;

/** What was done for a working clone before its turn. */
export interface CloneAhead {
  /** The first clone, made beside its folder. */
  temp?: Awaited<ReturnType<typeof cloneBeside>>;
  /** Why the first clone failed. */
  error?: unknown;
  fetched?: Awaited<ReturnType<typeof git>>;
}

/** The real path, as macOS and Windows compare it, also of a folder that is not there yet. */
function realFolder(path: string): string {
  const real = (at: string): string => {
    try {
      return realpathSync.native(at);
    } catch {
      return dirname(at) === at ? at : join(real(dirname(at)), basename(at));
    }
  };
  return foldedPath(real(path).split(sep).join("/"));
}

/** The folders git works in for a source: its own and, for a worktree, the repository it shares. */
async function gitFolders(source: Source): Promise<string[]> {
  if (source.kind === "local") return [realFolder(source.local)];
  if (source.kind !== "clone") return [];
  const own = realFolder(source.path);
  const dotGit = join(source.path, ".git");
  if (!existsSync(dotGit)) return [own];
  try {
    if (statSync(dotGit).isDirectory()) return [own, realFolder(dotGit)];
    const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    return [own, realFolder(await gitOut(args, source.path))];
  } catch {
    // Not a repository git can read: its turn reports that.
    return [own];
  }
}

/** A local remote may itself be waiting for its turn to fast-forward. */
async function localOrigins(source: CloneSource): Promise<string[]> {
  const existing = existsSync(join(source.path, ".git"));
  const urls = existing
    ? (await gitOut(["remote", "-v"], source.path))
        .split("\n")
        .flatMap((line) => line.match(/\t(.+) \(fetch\)$/)?.[1] ?? [])
    : [gitUrl(source.git)];
  const origins: string[] = [];
  for (const url of urls) {
    if (url.startsWith("file://")) origins.push(realFolder(fileURLToPath(url)));
    else if (isAbsolute(url) || !/^[^/]+:/.test(url))
      origins.push(realFolder(resolve(existing ? source.path : process.cwd(), url)));
  }
  return origins;
}

/** The working clones that share no folder with another source, so git can run in them any time. */
async function separateClones(sources: readonly Source[]) {
  const folders = await Promise.all(sources.map(gitFolders));
  const separate = sources.filter(
    (source, i): source is CloneSource =>
      source.kind === "clone" &&
      !folders.some(
        (others, j) =>
          i !== j &&
          others.some((other) =>
            folders[i]?.some((folder) => inside(folder, other) || inside(other, folder)),
          ),
      ),
  );
  return { separate, folders: folders.flat() };
}

/**
 * Clones or fetches working clones up to four at a time. Nothing here can prompt: a git that
 * several run beside has no terminal and asks no credential helper to. One that failed for want of
 * a prompt, or because the server refused that many connections, is left to run alone in its turn.
 * Everything else, such as moving a clone into place or merging, waits for the source's turn.
 */
export function prefetchClones(
  places: Places,
  sources: readonly Source[],
  drainGit: () => Promise<void>,
  wanted: (source: CloneSource) => boolean,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const quiet: typeof git = (args, options) =>
    git(["-c", "credential.interactive=false", ...args], { ...options, signal });

  const work = async (source: CloneSource, folders: string[]): Promise<CloneAhead | undefined> => {
    const origins = await localOrigins(source);
    if (
      origins.some((origin) => folders.some((path) => inside(path, origin) || inside(origin, path)))
    )
      return undefined;
    const dir = source.path;
    const started = performance.now();
    const slow = () => performance.now() - started > PROMPT_MS;
    if (!existsSync(join(dir, ".git"))) {
      // Its turn reports a folder that is in the way.
      if (lstatSync(dir, { throwIfNoEntry: false })) return undefined;
      try {
        return { temp: await cloneBeside(places, source, quiet) };
      } catch (error) {
        // Clones that share a slow line may each run out of time where one alone would not.
        const again = error instanceof GitError && (error.result.timedOut || !slow());
        return again ? undefined : { error };
      }
    }
    if ((await upstreamOf(dir, quiet)).code !== 0) return undefined;
    const fetched = await fetchUpstream(dir, quiet);
    return fetched.code === 0 || (!fetched.timedOut && slow()) ? { fetched } : undefined;
  };

  const ahead = new Map<Source, Promise<CloneAhead | undefined>>();
  const started = separateClones(sources).then(({ separate, folders }) => {
    const queue = separate.filter(wanted).map((source) => {
      const { promise, resolve } = Promise.withResolvers<CloneAhead | undefined>();
      ahead.set(source, promise);
      return () => work(source, folders).then(resolve, () => resolve(undefined));
    });
    return { run: runTogether(queue) };
  });

  return {
    async drain() {
      await (
        await started
      ).run;
      return ahead.size > 0;
    },
    take: async (source: CloneSource) => {
      const { run } = await started;
      const result = await ahead.get(source);
      // A server that refused concurrent connections can refuse the retry for the same reason.
      if (!result && wanted(source)) await Promise.all([run, drainGit()]);
      return result;
    },
    async finish() {
      controller.abort();
      await (
        await started
      ).run;
      for (const result of ahead.values()) (await result)?.temp?.dispose();
    },
  };
}

/** Runs jobs in order, up to four at a time. */
export async function runTogether(queue: (() => Promise<void>)[]) {
  const drain = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) await job();
  };
  await Promise.all(Array.from({ length: TOGETHER }, drain));
}
