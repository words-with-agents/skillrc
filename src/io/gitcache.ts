import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, posix } from "node:path";
import { UserError } from "./errors.ts";
import { execSignal, git, GitError } from "fleethosts/exec";
import {
  copyCached,
  isRecord,
  isRunning,
  readJsonOrNothing,
  samePath,
  sha256,
  writeJson,
} from "./fs.ts";
import { checkoutProblem, GIT_FOLDER, nameKey } from "./names.ts";
import type { Places } from "fleethosts/places";

/** `owner/repo` and `github:owner/repo` become GitHub HTTPS URLs; anything else is a git URL already. */
export function gitUrl(spec: string): string {
  const github = spec.match(/^(?:github:)?([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
  if (github && !spec.startsWith(".")) return `https://github.com/${github[1]}/${github[2]}.git`;
  const gitlab = spec.match(/^gitlab:(.+?)(?:\.git)?$/);
  if (gitlab) return `https://gitlab.com/${gitlab[1]}.git`;
  return spec;
}

/** A repository URL reduced to host and path, so its https, ssh and `owner/repo` forms compare equal. */
export const repoKey = (spec: string) =>
  gitUrl(spec)
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//, "")
    .replace(/^[^@/]+@/, "")
    .replace(":", "/")
    .replace(/(\.git)?\/?$/, "");

/** A ref that names a commit: a full id, or a prefix of one at least 7 hex digits long. */
export const isCommitRef = (ref: string) => /^[0-9a-f]{7,40}$/i.test(ref);

export const NO_GIT_REDIRECTS = ["-c", "http.followRedirects=false"];

/** A path left out of a checkout because another path takes its folder on macOS and Windows. */
export interface Collision {
  /** The path left out, up to the part that collides. */
  path: string;
  /** The path kept in its place. */
  kept: string;
}

/**
 * A path Windows can't write. Windows leaves it out of a checkout; Linux and macOS write it, as git
 * does in a working clone, and warn that the fleet's Windows machines lack it. A name that is git's
 * own folder somewhere (`.GIT`) is left out everywhere.
 */
export interface Refusal {
  /** The path, up to the part Windows refuses. */
  path: string;
  /** Why, as `checkoutProblem` says it. */
  problem: string;
}

export interface CachedClone {
  /** The files of `commit`, without a .git folder. */
  dir: string;
  commit: string;
  collisions: Collision[];
  refused: Refusal[];
  /** Paths of git submodules in the commit: their folders are empty, since nothing fetches them. */
  submodules: string[];
  /** `dir` lacks the files that `skillsOnly` leaves out; absent when it holds every file. */
  skillsOnly?: true;
  /** The bare repository the cache keeps, which holds `commit` and the commits fetched before. */
  repo?: string;
  /** The commit written out before this fetch, when this fetch brought another. */
  previous?: string;
}

/**
 * Paths that macOS and Windows would write into one folder (names that differ by case, Unicode
 * normalization or trailing dots), other than the first of each, comparing names byte by byte. Every system leaves
 * the same ones out, so a fleet gets the same skills on Linux too.
 */
export function collisions(paths: readonly string[]): Collision[] {
  const parts = paths.map((path) => path.split("/").map((part) => Buffer.from(part)));
  const byFolder = (a: Buffer[], b: Buffer[]) => {
    for (const [i, left] of a.entries()) {
      const right = b[i];
      if (right === undefined) break;
      const order = Buffer.compare(left, right);
      if (order !== 0) return order;
    }
    return a.length - b.length;
  };
  const owner = new Map<string, string>();
  const found = new Map<string, string>();
  for (const path of parts.sort(byFolder)) {
    let key = "";
    let actual = "";
    for (const part of path) {
      key += `/${nameKey(part.toString())}`;
      actual += `/${part.toString()}`;
      const kept = owner.get(key);
      if (kept === undefined) owner.set(key, actual);
      else if (kept !== actual) {
        found.set(actual.slice(1), kept.slice(1));
        break;
      }
    }
  }
  return [...found].map(([path, kept]) => ({ path, kept }));
}

/**
 * Paths that Windows can't write, or that would write into another folder there (an 8.3 short
 * name). Only Windows leaves them out (see `Refusal`).
 */
export function refusals(paths: readonly string[]): Refusal[] {
  const found = new Map<string, string>();
  for (const path of paths) {
    const parts = path.split("/");
    for (const [i, part] of parts.entries()) {
      const problem = checkoutProblem(part);
      if (!problem) continue;
      found.set(parts.slice(0, i + 1).join("/"), problem);
      break;
    }
  }
  return [...found].map(([path, problem]) => ({ path, problem }));
}

export const cloneKey = (url: string, ref?: string) => sha256(`${url}#${ref ?? ""}`).slice(0, 16);

export function hasCachedClone(url: string, ref: string | undefined, root: string): boolean {
  return markedCommit(join(root, `${cloneKey(url, ref)}.json`)) !== undefined;
}

/**
 * The files of `url` at `ref` (default branch when absent), kept under `root` between runs. The
 * `skills` package clones into a temporary folder on every call; this cache is what lets a timer
 * run cheap and lets `--offline` work.
 *
 * Use a platform-local `root`: a cached checkout can omit paths its operating system cannot write.
 *
 * With `skillsOnly`, the checkout has every folder and link of the commit, but only the files that
 * finding and copying its skills reads (see `skillFiles`). The commit is fetched without files, then
 * the missing ones are asked for together. Such a checkout does not serve a caller that wants every
 * file: that one downloads the rest, or throws when it may not.
 *
 * git keeps a bare repository, and each new commit is written out to a fresh folder from its tree,
 * never updated in place: a checkout that git later compares with the disk misreads names on
 * macOS, where the file system folds case and Unicode normalization, and `git clean` then deletes
 * files it took for untracked.
 */
export async function fetchClone(
  places: Places,
  url: string,
  ref: string | undefined,
  root: string,
  {
    offline = false,
    readOnly = false,
    check,
    cacheUrl = url,
    skillsOnly = false,
    seed,
    signal: backgroundSignal,
  }: {
    offline?: boolean;
    readOnly?: boolean;
    cacheUrl?: string;
    /** The caller reads only skills: leave out the files of the repository that no skill has. */
    skillsOnly?: boolean;
    /**
     * Another cache's `root`: a repository missing here starts as a copy of the one there, so the
     * fetch brings only what that lacks. Nothing is written there, and nothing it holds is trusted
     * to be whole: when a fetch or checkout from the copy fails, it starts over from nothing.
     */
    seed?: string;
    signal?: AbortSignal;
    /** Why `url` may not be fetched, asked in the cache's own repository right before each fetch. */
    check?: (url: string, cwd: string) => Promise<string | undefined>;
  } = {},
): Promise<CachedClone> {
  const signal = execSignal(backgroundSignal);
  signal?.throwIfAborted();
  const key = cloneKey(cacheUrl, ref);
  const cache = {
    repo: join(root, `${key}.git`),
    tree: join(root, key),
    marker: join(root, `${key}.json`),
  };
  const serves = (held: Marker) => skillsOnly || !held.skillsOnly;
  const partial = () =>
    new UserError(`${url} has only its skills in the cache; fetch it online for every file`);
  if (readOnly) {
    const marked = markedCommit(cache.marker);
    if (!marked) throw new UserError(`${url} has never been fetched and --offline is set`);
    if (!existsSync(cache.tree))
      throw new UserError(`${url} has no cached checkout; run sync without --dry-run to repair it`);
    if (readdirSync(root).some((file) => file.startsWith(`${key}.`) && file.endsWith(".pending")))
      throw new UserError(
        `${url} has an unfinished checkout; run sync without --dry-run to repair it`,
      );
    if (!serves(marked)) throw partial();
    return { dir: cache.tree, ...marked };
  }
  const runGit: typeof git = (args, options) => git(args, { ...options, signal: backgroundSignal });
  await recoverTree(cache, root, key, runGit, signal);
  let written = readMarker(cache.marker, cache.tree);
  if (offline) {
    if (!written) throw new UserError(`${url} has never been fetched and --offline is set`);
    if (!serves(written)) throw partial();
    return { dir: cache.tree, ...written };
  }
  // A commit never changes: once written out, a ref that names one needs no fetch.
  if (
    written &&
    ref &&
    isCommitRef(ref) &&
    written.commit.startsWith(ref.toLowerCase()) &&
    serves(written)
  )
    return { dir: cache.tree, ...written, repo: cache.repo };
  const name = `${places.program}-${key}`;
  const whole = join(cache.repo, `${places.program}-whole.json`);
  const allowed = async () => {
    const problem = await check?.(url, cache.repo);
    if (problem) throw new UserError(problem);
    // Git appends command-line URLs after configured ones and fetches from the first.
    const inherited = await runGit(["config", "--get-all", `remote.${name}.url`], {
      cwd: cache.repo,
      allowFail: true,
    });
    if (inherited.code !== 1) throw new UserError(`cannot isolate git remote ${name}`);
  };
  const remote: Remote = {
    name,
    refs: `refs/${places.program}`,
    config: [
      ...(check ? NO_GIT_REDIRECTS : []),
      // Named for each command only, so the URL is not stored and git, which downloads a missing
      // file by itself when it can, has nowhere to ask.
      "-c",
      `remote.${name}.url=${url}`,
      ...(signal ? ["-c", "maintenance.autoDetach=false", "-c", "gc.autoDetach=false"] : []),
    ],
    runGit,
  };
  let refused = false;
  for (let attempt = 0; ; attempt++) {
    const fresh = !(existsSync(cache.repo) && (await usable(cache.repo, runGit)));
    let commit: string;
    let files: string[] = [];
    let seeded = false;
    try {
      if (fresh) {
        rmSync(cache.repo, { recursive: true, force: true });
        mkdirSync(root, { recursive: true });
        seeded =
          seed !== undefined &&
          attempt === 0 &&
          (await copyRepo(join(seed, `${key}.git`), cache.repo)) &&
          (await usable(cache.repo, runGit));
        if (!seeded) {
          rmSync(cache.repo, { recursive: true, force: true });
          // No template: its sample hooks are the deepest files, and nothing here runs hooks.
          await runGit(["init", "--quiet", "--bare", "--template=", "--", cache.repo]);
        }
      }
      await allowed();
      const reason = readJsonOrNothing(whole);
      const filter = skillsOnly && !refused && reason !== "server" && reason !== "tree";
      commit = await fetchCommit(url, ref, cache.repo, remote, filter);
      if (refused) writeJson(whole, "server");
      if (written?.commit !== commit || !serves(written)) {
        const missing = await missingFiles(cache.repo, commit, skillsOnly, runGit);
        files = missing.files;
        if (files.length > 0) {
          await allowed();
          await fetchFiles(files, cache.repo, remote);
          // A cache that needed every file gets the next ones with their commit, in one request.
          if (missing.all) {
            if (skillsOnly) writeJson(whole, "tree");
            await runGit(["config", "--unset-all", `remote.${remote.name}.partialclonefilter`], {
              cwd: cache.repo,
            });
          }
        }
      }
    } catch (error) {
      // The copy or the network: only a fetch without the copy tells. One that ran out of time
      // would again.
      if (seeded && !signal?.aborted && !(error instanceof GitError && error.result.timedOut)) {
        rmSync(cache.repo, { recursive: true, force: true });
        continue;
      }
      const refuses = files.length > 0 ? REFUSES_FILES : REFUSES_FILTER;
      if (!refused && error instanceof GitError && refuses.test(error.result.stderr)) {
        refused = true;
        rmSync(cache.repo, { recursive: true, force: true });
        continue;
      }
      // The network or the remote: a cache with a commit stays for --offline and later runs.
      if (fresh) rmSync(cache.repo, { recursive: true, force: true });
      else if (signal?.aborted) removeInterruptedFetchLocks(cache.repo, places);
      throw error;
    }
    try {
      if (written?.commit === commit && serves(written))
        return { dir: cache.tree, ...written, repo: cache.repo };
      const paths = await writeTree(cache, commit, skillsOnly, runGit, signal);
      if (paths.skillsOnly && readJsonOrNothing(whole) === "tree") rmSync(whole, { force: true });
      return {
        dir: cache.tree,
        commit,
        ...paths,
        repo: cache.repo,
        ...(written && written.commit !== commit ? { previous: written.commit } : {}),
      };
    } catch (error) {
      // The fetch worked, so the cache itself is broken: start it over, once.
      if (
        signal?.aborted ||
        attempt > 0 ||
        !(error instanceof GitError) ||
        error.result.code === null
      )
        throw error;
      for (const path of Object.values(cache)) rmSync(path, { recursive: true, force: true });
      written = undefined;
    }
  }
}

/**
 * Copies a bare repository that a sync or `git gc` may be changing. Refs come before objects, as git
 * writes them after, so the copy names no commit fetched meanwhile that it lacks. The locks and
 * half-written packs of a running git are its own.
 */
const copyRepo = async (from: string, to: string) =>
  (await copyCached(from, to, (name) => name !== "objects" && !name.endsWith(".lock"))) &&
  (await copyCached(
    join(from, "objects"),
    join(to, "objects"),
    (name) => !/^tmp_|\.lock$/.test(name),
  ));

/** A server set not to leave files out. One that does not know how sends them all instead. */
const REFUSES_FILTER = /filter '.*' not supported/;

/** A server that sends no file by its id, as git's first protocol does unless set to. */
const REFUSES_FILES = /unadvertised object|not our ref/;

/** Whether this system leaves out the paths Windows can't write (`Refusal`). */
const SKIPS_REFUSED = process.platform === "win32";

type Marker = Omit<CachedClone, "dir">;

function readMarker(marker: string, tree: string): Marker | undefined {
  if (!existsSync(tree)) return undefined;
  return markedCommit(marker);
}

function markedCommit(marker: string): Marker | undefined {
  const raw = readJsonOrNothing(marker);
  if (
    !isRecord(raw) ||
    typeof raw.commit !== "string" ||
    !Array.isArray(raw.collisions) ||
    !Array.isArray(raw.refused) ||
    !Array.isArray(raw.submodules)
  )
    return undefined;
  return {
    commit: raw.commit,
    collisions: raw.collisions,
    refused: raw.refused,
    submodules: raw.submodules,
    ...(raw.skillsOnly === true ? { skillsOnly: true } : {}),
  };
}

/**
 * Finishes what a killed `writeTree` left: its folders beside the tree are deleted, or the old
 * tree goes back when it was moved aside and the new one never arrived. A tree that is missing
 * altogether is written again from the repository, which needs no network, so `--offline` works.
 */
async function recoverTree(
  cache: CacheFiles,
  root: string,
  key: string,
  runGit: typeof git,
  signal?: AbortSignal,
) {
  if (!existsSync(root)) return;
  // The publication journal precedes both renames. With no temp tree left, the
  // new tree arrived: finish its metadata before considering the old tree garbage.
  for (const name of readdirSync(root)) {
    const match = new RegExp(`^${key}\\.(\\d+)\\.pending$`).exec(name);
    if (!match || isRunning(Number(match[1]))) continue;
    const pending = join(root, name);
    const temp = join(root, `${key}.${match[1]}.tmp`);
    if (!existsSync(temp) && existsSync(cache.tree)) {
      const metadata = markedCommit(pending);
      if (metadata) writeJson(cache.marker, metadata);
    }
    rmSync(pending, { force: true });
  }
  const pattern = new RegExp(`^${key}\\.(\\d+)\\.(tmp|old)$`);
  let busy = false;
  for (const name of readdirSync(root)) {
    const match = pattern.exec(name);
    if (!match) continue;
    if (isRunning(Number(match[1]))) {
      // A process between moving the tree aside and renaming its new one in finishes it itself;
      // one still writing its .tmp finds the tree written here and replaces it as usual.
      if (match[2] === "old") busy = true;
    } else if (match[2] === "old" && !existsSync(cache.tree))
      renameSync(join(root, name), cache.tree);
    else rmSync(join(root, name), { recursive: true, force: true });
  }
  if (busy || existsSync(cache.tree) || !existsSync(cache.repo)) return;
  const marked = markedCommit(cache.marker);
  if (!marked || !(await usable(cache.repo, runGit))) return;
  try {
    await writeTree(cache, marked.commit, marked.skillsOnly === true, runGit, signal);
  } catch (error) {
    // The commit is not in the repository after all: the next fetch writes the tree.
    if (!(error instanceof GitError)) throw error;
  }
}

/** Removes uncommitted locks after Git has stopped, leaving published refs and objects intact. */
function removeInterruptedFetchLocks(repo: string, places: Places) {
  for (const lock of [
    "shallow.lock",
    "packed-refs.lock",
    "reftable/tables.list.lock",
    "objects/maintenance.lock",
    "objects/pack/multi-pack-index.lock",
    "objects/pack/multi-pack-index.d/multi-pack-index-chain.lock",
    "gc.pid.lock",
    "gc.log.lock",
  ])
    rmSync(join(repo, lock), { force: true });
  const refs = join(repo, "refs", places.program);
  if (!existsSync(refs)) return;
  for (const entry of readdirSync(refs, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".lock"))
      rmSync(join(entry.parentPath, entry.name), { force: true });
  }
}

interface Remote {
  refs: string;
  name: string;
  /** What names its URL, and how to talk to it. */
  config: readonly string[];
  runGit: typeof git;
}

/**
 * Fetches `ref` and returns its commit, under `refs/<program>/`. A ref that is no branch or tag is
 * read as a commit.
 */
async function fetchCommit(
  url: string,
  ref: string | undefined,
  repo: string,
  { name, refs, config, runGit }: Remote,
  filter: boolean,
): Promise<string> {
  const fetch = [
    ...config,
    "fetch",
    "--quiet",
    "--no-tags",
    ...(filter ? ["--filter=blob:none"] : []),
  ];
  const args = [...fetch, "--depth", "1", "--", name, `+${ref ?? "HEAD"}:${refs}/incoming`];
  const fetched = await runGit(args, {
    cwd: repo,
    allowFail: true,
    timeoutMs: 600_000,
    keepTerminal: true,
  });
  if (fetched.code === 0) {
    const parsed = await runGit(["rev-parse", "--verify", "FETCH_HEAD^{commit}"], { cwd: repo });
    const commit = parsed.stdout.trim();
    // Keep the previous commit pinned through the fetch while `incoming` protects the new one.
    await runGit(["update-ref", `${refs}/fetched`, commit], { cwd: repo });
    return commit;
  }
  // A full commit id is fetched as it is; a remote gives no way to look up a shorter one, so it
  // is found in the history of every branch and tag.
  if (fetched.code === null || !ref || !isCommitRef(ref) || ref.length === 40)
    throw new GitError(args, fetched);
  const status = await runGit(["rev-parse", "--is-shallow-repository"], { cwd: repo });
  const shallow = status.stdout.trim() === "true";
  await runGit(
    [
      ...fetch,
      ...(shallow ? ["--unshallow"] : []),
      "--",
      name,
      `+refs/heads/*:${refs}/heads/*`,
      `+refs/tags/*:${refs}/tags/*`,
    ],
    { cwd: repo, timeoutMs: 600_000, keepTerminal: true },
  );
  const found = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd: repo,
    allowFail: true,
  });
  if (found.code !== 0)
    throw new Error(
      `${url} has no branch, tag or commit ${ref}${found.stderr ? `: ${found.stderr.trim()}` : ""}`,
    );
  return found.stdout.trim();
}

/** The ids of the files to write out for `commit` that the repository does not hold, and whether it needs all. */
async function missingFiles(
  repo: string,
  commit: string,
  skillsOnly: boolean,
  runGit: typeof git,
): Promise<{ files: string[]; all: boolean }> {
  const listed = await runGit(["rev-list", "--objects", "--missing=print", `${commit}^{tree}`], {
    cwd: repo,
    allowFail: true,
  });
  const missing = new Set(listed.stdout.match(/^\?.+$/gm)?.map((line) => line.slice(1)));
  // A repository git can't read is found broken, and started over, when its files are written.
  if (listed.code !== 0 || missing.size === 0) return { files: [], all: false };
  const entries = await listTree(repo, commit, runGit);
  const chosen = skillsOnly ? skillFiles(entries) : undefined;
  const ids = new Set((chosen ?? entries).map(({ id }) => id));
  return { files: [...ids].filter((id) => missing.has(id)), all: !chosen };
}

/** Downloads files by their ids, all in one request. */
async function fetchFiles(ids: readonly string[], repo: string, { name, config, runGit }: Remote) {
  // git would tell the server which commits it has, and the server would then leave out their files.
  const negotiation = ["-c", "fetch.negotiationAlgorithm=noop"];
  const fetch = ["fetch", "--quiet", "--no-tags", "--no-auto-maintenance", "--stdin", "--", name];
  await runGit([...config, ...negotiation, ...fetch], {
    cwd: repo,
    input: ids.map((id) => `${id}\n`).join(""),
    timeoutMs: 600_000,
    keepTerminal: true,
  });
}

interface CacheFiles {
  repo: string;
  tree: string;
  marker: string;
}

/**
 * Writes the files of `commit` to a new folder that then replaces `cache.tree`, leaving out the
 * paths that would share a folder on macOS and Windows, and on Windows those it can't write.
 * Returns those, the submodules, and whether it left out files that no skill has.
 */
async function writeTree(
  cache: CacheFiles,
  commit: string,
  skillsOnly: boolean,
  runGit: typeof git,
  signal?: AbortSignal,
): Promise<Pick<CachedClone, "collisions" | "refused" | "submodules" | "skillsOnly">> {
  const temp = `${cache.tree}.${process.pid}.tmp`;
  const old = `${cache.tree}.${process.pid}.old`;
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { recursive: true });
  try {
    const paths = await checkoutTree(cache.repo, commit, skillsOnly, temp, runGit);
    const metadata = { commit, ...paths };
    writeJson(`${cache.tree}.${process.pid}.pending`, metadata);
    // Moved aside, not deleted, so a kill here leaves a whole tree for `recoverTree`.
    const replaced = existsSync(cache.tree);
    if (replaced) renameSync(cache.tree, old);
    renameSync(temp, cache.tree);
    writeJson(cache.marker, metadata);
    rmSync(`${cache.tree}.${process.pid}.pending`, { force: true });
    if (replaced) rmSync(old, { recursive: true, force: true });
    return paths;
  } finally {
    if (signal?.aborted) rmSync(join(cache.repo, "index.lock"), { force: true });
    // Keep an unpublished temp beside its journal so recovery can distinguish rollback.
    if (!existsSync(`${cache.tree}.${process.pid}.pending`))
      rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * Reads an independent checkout without publishing it or changing the cached index. Downloads
 * nothing, so a commit fetched with `skillsOnly` can only be read with it.
 */
export async function withGitTree<T>(
  repo: string,
  commit: string,
  read: (dir: string) => Promise<T> | T,
  { skillsOnly = false }: { skillsOnly?: boolean } = {},
): Promise<T> {
  const temp = mkdtempSync(`${repo}.inspect-`);
  try {
    const tree = join(temp, "tree");
    mkdirSync(tree);
    await checkoutTree(repo, commit, skillsOnly, tree, git, join(temp, "index"));
    return await read(tree);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

interface TreeEntry {
  line: string;
  mode: string;
  id: string;
  path: string;
}

async function listTree(repo: string, commit: string, runGit: typeof git): Promise<TreeEntry[]> {
  const listed = await runGit(["ls-tree", "-r", "-z", "--full-tree", commit], { cwd: repo });
  return listed.stdout
    .trim()
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const [mode = "", , id = ""] = line.slice(0, tab).split(" ");
      return { line, mode, id, path: line.slice(tab + 1) };
    });
}

const foldPath = (path: string) => path.split("/").map(nameKey).join("/");

/** Files outside a skill's folder that finding skills reads, or that say how git writes a skill's. */
const READ_FOR_SKILLS =
  /(?:^|\/)(?:\.gitattributes|skills-lock\.json|skills\.sh\.json|\.claude-plugin(?:\/[^/]+)?)$/;

/**
 * The entries that finding and copying skills needs: the files of every folder with a SKILL.md,
 * `READ_FOR_SKILLS`, and every link and submodule. Undefined to take them all: a skill at the root,
 * a link among those files, which may lead to any other, or a repository that is mostly skills,
 * where a second request at each update costs more than the few files it leaves out. Names are
 * compared as macOS and Windows find them.
 */
function skillFiles(entries: TreeEntry[]): TreeEntry[] | undefined {
  const keyed = entries.map((entry) => ({ entry, key: foldPath(entry.path) }));
  const skills = new Set(
    keyed
      .filter(({ key }) => posix.basename(key) === "skill.md")
      .map(({ key }) => posix.dirname(key)),
  );
  if (skills.has(".")) return undefined;
  const inSkill = (key: string) => {
    for (let at = key.lastIndexOf("/"); at > 0; at = key.lastIndexOf("/", at - 1))
      if (skills.has(key.slice(0, at))) return true;
    return false;
  };
  const chosen: TreeEntry[] = [];
  for (const { entry, key } of keyed) {
    const read = READ_FOR_SKILLS.test(key) || inSkill(key);
    if (read && entry.mode === "120000") return undefined;
    if (read || entry.mode === "120000" || entry.mode === "160000") chosen.push(entry);
  }
  return chosen.length * 2 < entries.length ? chosen : undefined;
}

async function checkoutTree(
  repo: string,
  commit: string,
  skillsOnly: boolean,
  dir: string,
  runGit: typeof git,
  indexFile?: string,
) {
  const entries = await listTree(repo, commit, runGit);
  const refused = refusals(entries.map((entry) => entry.path));
  const within = (paths: readonly { path: string }[]) => (file: string) =>
    paths.some(({ path }) => file === path || file.startsWith(`${path}/`));
  const skipped = refused.filter(({ problem }) => SKIPS_REFUSED || problem === GIT_FOLDER);
  const writable = entries.filter((entry) => !within(skipped)(entry.path));
  const left = collisions(writable.map((entry) => entry.path));
  const kept = writable.filter((entry) => !within(left)(entry.path));
  const submodules = entries.filter((entry) => entry.mode === "160000").map((entry) => entry.path);
  // Names go to and from git byte for byte, compared with their case.
  const at = [
    "-c",
    "core.precomposeunicode=false",
    "-c",
    "core.ignorecase=false",
    ...(indexFile === undefined ? [] : ["-c", "core.symlinks=true"]),
    `--work-tree=${dir}`,
  ];
  // The index gets only the paths written out: git refuses paths Windows can't write.
  const options = { cwd: repo, indexFile, noFetch: true };
  await runGit([...at, "read-tree", "--empty"], options);
  await runGit([...at, "update-index", "-z", "--index-info"], {
    ...options,
    input: kept.map((entry) => `${entry.line}\0`).join(""),
  });
  const files = skillsOnly ? skillFiles(entries) : undefined;
  if (files) {
    // The index took these paths, so none leads out of `dir`.
    for (const folder of new Set(kept.map(({ path }) => posix.dirname(path))))
      mkdirSync(join(dir, folder), { recursive: true });
    const chosen = new Set(files);
    await runGit([...at, "checkout-index", "-z", "--stdin", "--force"], {
      ...options,
      input: kept
        .filter((entry) => chosen.has(entry))
        .map((entry) => `${entry.path}\0`)
        .join(""),
    });
  } else await runGit([...at, "checkout-index", "--all", "--force"], options);
  return { collisions: left, refused, submodules, ...(files ? { skillsOnly: true as const } : {}) };
}

/**
 * The cache is a repository of its own (git does not climb from a broken one to a parent
 * repository, such as a HOME kept in git). Throws when git can't run.
 */
async function usable(repo: string, runGit: typeof git): Promise<boolean> {
  const run = await runGit(["rev-parse", "--absolute-git-dir"], { cwd: repo, allowFail: true });
  if (run.code === null && !run.timedOut) throw new GitError(["rev-parse"], run);
  const gitDir = run.code === 0 ? run.stdout.trim() : undefined;
  if (gitDir === undefined) return false;
  // samePath reads Windows 8.3 names (RUNNER~1) as the full names git prints.
  return samePath(gitDir, repo);
}

/** Splits `<repo>//<path>` (as in `github:org/repo//team.json`) into the repository and the file. */
export function splitRepoPath(spec: string): { repo: string; path: string } | undefined {
  const scheme = spec.indexOf("://");
  const from = scheme >= 0 ? scheme + 3 : 0;
  const at = spec.indexOf("//", from);
  if (at < 0) return undefined;
  return { repo: spec.slice(0, at), path: spec.slice(at + 2) };
}
