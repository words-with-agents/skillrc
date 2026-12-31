import { realpathSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { isDiagnostic, type SkillSource } from "skills";
import { git, GitError, hasControllingTerminal } from "fleethosts/exec";
import { type Places, placePaths } from "fleethosts/places";
import {
  type CachedClone,
  cloneKey,
  fetchClone,
  GIT_FOLDER,
  gitUrl,
  globBase,
  globFilter,
  inside,
  isRecord,
  nameKey,
  type Refusal,
  sha256,
  withGitTree,
} from "../../io/index.ts";
import type { CloneSource, GitSource, Source, VendoredSource } from "../plan.ts";
import { teamGitProblem } from "../teamurl.ts";
import type { SourceState, State } from "../state.ts";
import { discover, linkedFolders, withBase } from "./discover.ts";

// Git sources: the shared fetch cache, and proof that a repository dropped its skills.

// Vendored sources: copied into the store, guarded against overwriting local edits.

/** Whether a path of a source's repository is where its `skills` glob looks, or on the way there. */
export function lookedAt(source: Source): (path: string) => boolean {
  const base = source.kind !== "index" && source.skills ? globBase(source.skills) : "";
  return (path) =>
    !base || path === base || path.startsWith(`${base}/`) || base.startsWith(`${path}/`);
}

/**
 * A warning for each path of a git source or working clone that Windows can't write: Windows
 * leaves it out, as git does there, and Linux and macOS keep it, as git does there, so the
 * fleet's Windows machines lack it.
 */
export function windowsNames(source: Source, refused: readonly Refusal[], warnings: string[]) {
  const looked = lookedAt(source);
  for (const { path, problem } of refused)
    if (looked(path))
      warnings.push(
        problem === GIT_FOLDER
          ? `${source.id}: left out ${path} on every system: its name ${problem}; rename it upstream`
          : process.platform === "win32"
            ? `${source.id}: left out ${path}: its name ${problem}; rename it upstream`
            : `${source.id}: Windows machines lack ${path}: its name ${problem}; rename it upstream so every machine has it`,
      );
}

/**
 * Whether a source with no skills to discover still has files to reconcile: it gives files, or it
 * gave only files before (linked or pending review) and the manifest has just dropped them, which
 * unlinks them or drops the pending change.
 */
export const filesOnly = (source: VendoredSource, state: SourceState) =>
  !!source.files ||
  (Object.keys(state.skills).length === 0 &&
    Object.values(state.files ?? {}).some(
      (kind) => Object.keys(kind.items).length + Object.keys(kind.pending).length > 0,
    ));

export const gitDiscovery = (source: GitSource) =>
  sha256(JSON.stringify([gitUrl(source.git), source.ref, source.skills]));

async function gitTreePaths(repo: string, commit: string) {
  const tree = await git(
    [`--git-dir=${repo}`, "ls-tree", "-r", "-t", "-z", "--full-tree", commit],
    { allowFail: true },
  );
  if (tree.code !== 0 || tree.truncated) return undefined;
  return new Map(
    tree.stdout
      .split("\0")
      .filter(Boolean)
      .map((entry) => [entry.slice(entry.indexOf("\t") + 1), entry.slice(0, entry.indexOf(" "))]),
  );
}

function ancestorHasMode(tree: ReadonlyMap<string, string>, file: string, mode: string) {
  for (let folder = posix.dirname(file); folder !== "."; folder = posix.dirname(folder)) {
    if (tree.get(folder) === mode) return true;
    if (folder === "/") break;
  }
  return false;
}

function hasInTreeManifest(root: string, file: string) {
  try {
    const real = realpathSync(join(root, file));
    return inside(realpathSync(root), real) && statSync(real).isFile();
  } catch (error) {
    if (isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false;
    throw error;
  }
}

async function noCommittedSkills(
  source: GitSource,
  root: string,
  matches: (path: string) => boolean,
) {
  const handle = await discover(root, source.skills).catch((error: unknown) => {
    if (isDiagnostic(error, "SKILLS_NO_VALID_SKILLS")) return noSkills(root);
    if (isDiagnostic(error, "SKILLS_LOCAL_PATH_NOT_FOUND")) return undefined;
    throw error;
  });
  if (!handle) return true;
  try {
    const found = handle.skills.map((skill) => ({
      name: skill.name,
      path: withBase(source.skills, skill.path),
    }));
    return (
      !found.some(({ path }) => path === undefined || matches(path)) &&
      linkedFolders(source, root, found, []).length === 0
    );
  } finally {
    await handle.dispose();
  }
}

/** Proves empty discovery is an upstream change, not a broken cache or a different source. */
export async function allGone(
  source: GitSource,
  state: SourceState,
  { commit, repo, skillsOnly }: CachedClone,
  missingBase: boolean,
) {
  if (state.commit === undefined || repo === undefined) return false;
  const installed = Object.values(state.skills);
  if (state.gitDiscovery !== gitDiscovery(source)) return false;
  if (
    state.gitEmpty &&
    commit === state.commit &&
    installed.length === 0 &&
    Object.keys(state.pending).length === 0
  )
    return true;
  const matches = source.skills
    ? globFilter(source.skills, `${source.id}: skills glob`)
    : () => true;
  const tree = await gitTreePaths(repo, commit);
  if (!tree || (missingBase && (!source.skills || tree.has(globBase(source.skills))))) return false;
  const manifests: string[] = [];
  for (const record of installed) {
    if (record.path === undefined || !matches(record.path)) return false;
    const manifest = posix.join(record.path, "SKILL.md");
    if (tree.has(manifest) || ancestorHasMode(tree, manifest, "160000")) return false;
    manifests.push(manifest);
  }
  const hasManifest = [...tree.keys()].some((file) => nameKey(posix.basename(file)) === "skill.md");
  if (!hasManifest) return true;
  return withGitTree(
    repo,
    commit,
    (root) =>
      manifests.some((manifest) => hasInTreeManifest(root, manifest))
        ? false
        : noCommittedSkills(source, root, matches),
    { skillsOnly },
  );
}

/** A source with no skills to discover, for one that gives only files. */
export const noSkills = (dir: string): SkillSource => ({
  source: { input: dir, type: "local", url: dir },
  skills: [],
  dispose: async () => {},
});

/** A team manifest's repository, whose URL is checked and whose redirects are refused. */
const isTeamGit = (source: GitSource | CloneSource) =>
  source.kind === "git" && source.via !== undefined;

/** Fetches a git source into the cache under `cacheDir`: every file, or only its skills. */
export const fetchGitSource = (
  places: Places,
  source: GitSource | CloneSource,
  cacheDir: string,
  { signal, skillsOnly }: { signal?: AbortSignal; skillsOnly?: boolean } = {},
) =>
  fetchClone(places, gitUrl(source.git), source.ref, join(cacheDir, "git"), {
    signal,
    skillsOnly,
    // For a dry run, whose cache starts empty; a real sync's `cacheDir` is this one.
    seed: join(placePaths(places).cache(), "git"),
    // A team manifest's repository is checked again with the config of the fetch itself.
    check: isTeamGit(source) ? (url, cwd) => teamGitProblem(url, cwd, signal) : undefined,
  });

const gitSourceKey = (source: GitSource | CloneSource) => cloneKey(gitUrl(source.git), source.ref);

/**
 * Whether `source` may use what `from` fetched: the same repository and ref, and no team source
 * takes a fetch that skipped the team check. A checked fetch met no redirect, so any source may.
 */
const canReuse = (from: GitSource | CloneSource, source: GitSource | CloneSource) =>
  gitUrl(from.git) === gitUrl(source.git) &&
  from.ref === source.ref &&
  (isTeamGit(from) || !isTeamGit(source));

/**
 * Starts up to four fetches at a time. Sources sharing a cache and fetch policy share a promise.
 * Mixed policies and clone previews use the cache only in source order, so none can replace a
 * checkout while another source is still reading it. They reuse the last fetch that worked when
 * `canReuse` allows it; after one that failed, the next source tries again.
 */
export function prefetchGitSources(
  places: Places,
  sources: Source[],
  cacheDir: string,
  dryRun: boolean,
  state: State,
  drainClones: () => Promise<boolean> | undefined,
) {
  const byCache = new Map<string, GitSource | null>();
  // One checkout serves every source of a repository, so one that reads other files brings them all.
  const whole = new Set(
    sources
      .filter((source) => source.kind === "clone" || source.kind === "git")
      .filter(
        (source) => source.kind === "clone" || source.files || state.sources[source.id]?.files,
      )
      .map(gitSourceKey),
  );
  for (const source of sources) {
    if (source.kind === "clone" && dryRun) byCache.set(gitSourceKey(source), null);
    if (source.kind !== "git") continue;
    const key = gitSourceKey(source);
    const first = byCache.get(key);
    if (first === undefined) byCache.set(key, source);
    else if (
      first &&
      ((first.via === undefined) !== (source.via === undefined) ||
        gitUrl(first.git) !== gitUrl(source.git) ||
        first.ref !== source.ref)
    )
      byCache.set(key, null);
  }

  const fetches = new Map<string, Promise<CachedClone>>();
  const foreground = new Map<string, Promise<CachedClone>>();
  const inOrder = new Map<string, { from: GitSource | CloneSource; clone: CachedClone }>();
  const controller = new AbortController();
  const { signal } = controller;
  const jobs: { run: () => Promise<void>; reject: (reason: unknown) => void }[] = [];
  const active = new Set<Promise<void>>();
  const start = () => {
    while (active.size < 4) {
      const job = jobs.shift();
      if (!job) break;
      const done = job.run().finally(() => {
        active.delete(done);
        start();
      });
      active.add(done);
    }
  };
  const skillsOnly = (source: GitSource | CloneSource) => !whole.has(gitSourceKey(source));
  const enqueue = (source: GitSource | CloneSource, urgent: boolean) => {
    if (signal.aborted) return Promise.reject<CachedClone>(signal.reason);
    const { promise, resolve, reject } = Promise.withResolvers<CachedClone>();
    promise.catch(() => {});
    const job = {
      run: () =>
        fetchGitSource(places, source, cacheDir, { signal, skillsOnly: skillsOnly(source) }).then(
          resolve,
          reject,
        ),
      reject,
    };
    if (urgent) jobs.unshift(job);
    else jobs.push(job);
    start();
    return promise;
  };
  for (const [key, source] of byCache) {
    if (source) fetches.set(key, enqueue(source, false));
  }
  async function drain() {
    while (active.size) await Promise.all(active);
  }
  const fetchOrRetry = async (
    source: GitSource | CloneSource,
    key: string,
    shared: Promise<CachedClone> | undefined,
  ) => {
    try {
      return await (shared ?? enqueue(source, true));
    } catch (error) {
      if (signal.aborted || !(error instanceof GitError)) throw error;
      // A concurrent clone can cost a connection slot even without an interactive terminal.
      const hadClones = await drainClones();
      if (!hadClones && !hasControllingTerminal()) throw error;
      if (hadClones) await drain();
      signal.throwIfAborted();
      const retry =
        (shared && foreground.get(key)) ||
        fetchGitSource(places, source, cacheDir, { skillsOnly: skillsOnly(source) });
      if (shared) foreground.set(key, retry);
      return retry;
    }
  };
  return {
    fetch: async (source: GitSource | CloneSource) => {
      signal.throwIfAborted();
      const key = gitSourceKey(source);
      const shared = fetches.get(key);
      if (shared) return fetchOrRetry(source, key, shared);
      const last = inOrder.get(key);
      if (last && canReuse(last.from, source)) return last.clone;
      // The next fetch may replace the checkout this one describes.
      inOrder.delete(key);
      const clone = await fetchOrRetry(source, key, undefined);
      inOrder.set(key, { from: source, clone });
      return clone;
    },
    drain,
    async finish() {
      controller.abort();
      for (const job of jobs.splice(0)) job.reject(signal.reason);
      await Promise.all(active);
    },
  };
}
