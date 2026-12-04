import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  type Dirent,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, relative, sep } from "node:path";
import { git, GitError } from "fleethosts/exec";
import { type Places, placePaths } from "fleethosts/places";
import {
  changedFiles,
  changedModes,
  copyDir,
  copyExecuteBits,
  executables,
  fetchClone,
  findName,
  nameKey,
  gitUrl,
  globBase,
  hashDir,
  inside,
  isCommitRef,
  isErrno,
  errorMessage,
  isMergeScratch,
  lstat,
  mergeRecoveryPointer,
  mergeWorkspaceReceipt,
  moveDir,
  readMergeRecoveryPointer,
  registerMergeWorkspace,
  repoKey,
  sha256,
  UserError,
  tildify,
} from "../io/index.ts";
import { itemName, itemPath, parseItemId } from "./files.ts";
import {
  type Fork,
  type ForkChange,
  type InPlaceSource,
  isVendored,
  ITEM_KINDS,
  type ItemKind,
  type Plan,
  type PlanEdit,
  type Source,
} from "./plan.ts";
import { teamGitProblem } from "./teamurl.ts";
import { pendingGitBase, storePaths } from "./sources.ts";
import {
  loadState,
  saveState,
  type InstalledCopy,
  type PendingUpdate,
  type State,
} from "./state.ts";

interface Located {
  loaded: Plan;
  state: State;
  /** The skill's name as the program keeps it, which may differ from the typed one in case or Unicode form. */
  name: string;
  source: Source;
  /** The skill's entry under "forks", by the key the manifest gives it. */
  fork?: { key: string; fork: Fork };
  /** For a file (`<kind>/<path>`): its kind, and its folder's name in the store. */
  item?: { kind: ItemKind; key: string };
}

/**
 * An instruction file, subagent or command by its id, `<kind>/<path>`: prefer an active link,
 * then a pending update, then a retained installed copy.
 */
function locateItem(
  places: Places,
  loaded: Plan,
  state: State,
  typed: string,
): Located | undefined {
  const parsed = parseItemId(typed);
  if (!parsed) return undefined;
  const key = itemName(parsed.path);
  const linked = new Set(
    Object.values(state.links ?? {})
      .filter((record) => record.item === typed)
      .map((record) => record.source),
  );
  const active = loaded.sources.filter((source) => linked.has(source.id));
  const withRecord = (record: "pending" | "items") =>
    loaded.sources.filter(
      (source) =>
        (source.kind === "git" || source.kind === "npm") &&
        Object.hasOwn(state.sources[source.id]?.files?.[parsed.kind]?.[record] ?? {}, key),
    );
  const pending = active.length > 0 ? active : withRecord("pending");
  const candidates = pending.length > 0 ? pending : withRecord("items");
  if (candidates.length > 1)
    throw new UserError(
      `${typed} is ambiguous: it comes from ${candidates.map((source) => source.id).join(", ")}`,
    );
  const [source] = candidates;
  if (!source)
    throw new UserError(
      `no file "${typed}" is linked, pending or retained; run \`${places.program} list\``,
    );
  return { loaded, state, name: typed, source, item: { kind: parsed.kind, key } };
}

/** Where a vendored skill or file is kept: its folders in the store and its records. */
function kept(
  places: Places,
  state: State,
  source: Source,
  located: Pick<Located, "name" | "item">,
) {
  const sourceState = state.sources[source.id];
  const files = located.item ? sourceState?.files?.[located.item.kind] : undefined;
  const records: { skills: Record<string, InstalledCopy>; pending: Record<string, PendingUpdate> } =
    located.item
      ? { skills: files?.items ?? {}, pending: files?.pending ?? {} }
      : { skills: sourceState?.skills ?? {}, pending: sourceState?.pending ?? {} };
  const key = located.item?.key ?? located.name;
  const storeDir = located.item
    ? join(placePaths(places).store(source.id), located.item.kind)
    : placePaths(places).store(source.id);
  // A file's patch names it `<kind>/<path>`, its folder in the store holding only the file.
  const label = located.item
    ? posix.join(located.item.kind, posix.dirname(itemPath(located.item.key)))
    : located.name;
  return { records, key, store: storePaths(storeDir, key), label };
}

async function locate(
  places: Places,
  loaded: Plan,
  typed: string,
  { recover = false } = {},
): Promise<Located> {
  const state = loadState(places);
  const item = locateItem(places, loaded, state, typed);
  if (item) return item;
  const recovering = new Map<string, Source>();
  if (recover) {
    const key = nameKey(typed);
    for (const source of loaded.sources) {
      const saved = state.sources[source.id];
      if (!saved || !isVendored(source)) continue;
      for (const name of [...Object.keys(saved.skills), ...Object.keys(saved.pending)]) {
        if (nameKey(name) !== key || recovering.has(name)) continue;
        const { live } = storePaths(placePaths(places).store(source.id), name);
        if (existsSync(live) && activeMergeRecovery(places, realpathSync(live)) !== undefined)
          recovering.set(name, source);
      }
    }
  }
  // A linked skill, or one a review-mode source is holding back.
  const name =
    findName(
      [
        ...Object.keys(state.skills),
        ...Object.values(state.sources).flatMap((source) => Object.keys(source.pending)),
        ...recovering.keys(),
      ],
      typed,
    ) ?? typed;
  const recoverySource = recovering.get(name);
  if (recoverySource) return { loaded, state, name, source: recoverySource };
  const owner =
    state.skills[name]?.source ??
    Object.entries(state.sources).find(([, source]) => source.pending[name])?.[0];
  const source = loaded.sources.find((candidate) => candidate.id === owner);
  if (!source) throw new UserError(`no skill "${typed}" is linked; run \`${places.program} list\``);
  const key = findName(Object.keys(loaded.root.forks), name);
  const forked = key === undefined ? undefined : loaded.root.forks[key];
  const fork = key !== undefined && forked !== undefined ? { key, fork: forked } : undefined;
  return { loaded, state, name, source, fork };
}

/** The folder a linked skill is in use from. */
function linkedDir(state: State, name: string): string {
  const dir = state.skills[name]?.dir;
  if (dir === undefined) throw new UserError(`${name} is not linked on this machine`);
  return dir;
}

/** The source that `fork` and `adopt` move skills into: the first in-place source marked `adopt`, else the first clone. */
export function personalSource(sources: readonly Source[]): InPlaceSource | undefined {
  const inPlace = sources.filter(
    (source): source is InPlaceSource => source.kind === "clone" || source.kind === "local",
  );
  return (
    inPlace.find((source) => source.adopt) ?? inPlace.find((source) => source.kind === "clone")
  );
}

/** Folder where a personal source keeps skills: the base of its `skills` glob. */
export function personalSkillsDir(source: InPlaceSource): string {
  const root = source.kind === "clone" ? source.path : source.local;
  const base = source.skills ? globBase(source.skills) : "skills";
  return base ? join(root, base) : root;
}

/**
 * Throws unless `path`, where it exists, resolves inside the folder `root`: a link in a repository
 * may lead anywhere on this machine, and the program reads and writes only inside it. Where `path`
 * does not exist yet, its nearest existing folder is checked, which is where it would be made.
 */
export function confine(places: Places, root: string, path: string, what = "it") {
  if (!existsSync(root)) return;
  let existing = path;
  while (!lstat(existing) && dirname(existing) !== existing) existing = dirname(existing);
  let real: string | undefined;
  try {
    real = realpathSync(existing);
  } catch (error) {
    if (!isErrno(error, "ENOENT", "ELOOP")) throw error;
  }
  if (real === undefined || !inside(realpathSync(root), real))
    throw new UserError(
      `${tildify(path)} leads out of ${tildify(root)} through a link, so ${places.program} does not ${what}`,
    );
}

/**
 * Where `fork` and `adopt` put the skill `name`: in the personal source's skills folder, which must
 * not lead out of a working clone, since its links come from whoever pushes to the repository.
 */
function personalDestination(
  places: Places,
  source: InPlaceSource,
  name: string,
  what: string,
): string {
  const to = join(personalSkillsDir(source), name);
  if (source.kind === "clone") confine(places, source.path, to, what);
  return to;
}

/** One side of a diff: a folder (missing reads as empty) and the name its files get in the patch. */
interface Side {
  dir: string;
  label: "local" | "upstream";
}

/**
 * The patch from one copy of skill `name` to another. Both are copied into a scratch folder first,
 * so the headers read `local/<name>/SKILL.md` rather than store paths.
 */
async function diffDirs(places: Places, name: string, from: Side, to: Side): Promise<string> {
  const scratch = mkdtempSync(join(tmpdir(), `${places.program}-diff-`));
  try {
    for (const side of [from, to]) {
      const copy = join(scratch, side.label, name);
      if (existsSync(side.dir)) copyDir(places, side.dir, copy);
      else mkdirSync(copy, { recursive: true });
    }
    const args = [
      "-c",
      "core.quotepath=off",
      "diff",
      "--no-index",
      "--no-color",
      "--no-prefix",
      "--",
      `${from.label}/${name}`,
      `${to.label}/${name}`,
    ];
    const result = await git(args, { cwd: scratch, allowFail: true });
    if (result.code !== 0 && result.code !== 1) throw new GitError(args, result);
    return result.stdout;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function forkGitSource(loaded: Plan, fork: Fork) {
  return loaded.sources.find(
    (candidate) => candidate.kind === "git" && repoKey(candidate.git) === repoKey(fork.from),
  );
}

function nonGitFork(loaded: Plan, fork: Fork): boolean {
  if (fork.from.startsWith("npm:")) return true;
  if (fork.upstream !== undefined) return fork.upstream === "index";
  return (
    loaded.sources.some((source) => source.kind === "index" && source.index === fork.from) &&
    !(isCommitRef(fork.base ?? "") && forkGitSource(loaded, fork))
  );
}

/** Index and npm forks have no Git history to compare with. */
function gitFork(places: Places, loaded: Plan, name: string, fork: Fork) {
  if (nonGitFork(loaded, fork))
    throw new UserError(
      `${name} was forked from ${fork.from}, which is not a git repository, so ${places.program} has no upstream version to compare with; compare by hand, or fork it again from a git source`,
    );
}

/** The fork's folder in its upstream repository, which must not lead out of the repository. */
async function forkUpstream(
  places: Places,
  fork: { from: string; path: string },
  ref?: string,
  team = false,
) {
  const clone = await fetchClone(
    places,
    gitUrl(fork.from),
    ref,
    join(placePaths(places).cache(), "forks"),
    {
      check: team ? teamGitProblem : undefined,
    },
  );
  const dir = join(clone.dir, fork.path);
  confine(places, clone.dir, dir, `read it as the fork's upstream`);
  return { dir, commit: clone.commit };
}

/** Resolves a fork's base, with recovery guidance for the old importer's placeholder. */
async function forkBase(
  places: Places,
  fork: Fork,
  key: string,
  team = false,
): Promise<string | undefined> {
  if (fork.base === undefined) return undefined;
  try {
    return (await forkUpstream(places, fork, fork.base, team)).dir;
  } catch (error) {
    if (
      fork.base === "unknown" &&
      error instanceof GitError &&
      error.result.stderr.split(/\r?\n/).includes("fatal: couldn't find remote ref unknown")
    )
      throw new UserError(
        `the upstream has no ref named "unknown"; if an older ${places.program} imported this fork without a known base, remove "base" from "forks".${JSON.stringify(key)} in your manifest and run \`${places.program} merge ${key}\` again`,
      );
    throw error;
  }
}

function forkRepositoryLabel(from: string): string {
  if (/^[a-z][\w+.-]*:\/\//i.test(from)) {
    try {
      const url = new URL(from);
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      return url.href;
    } catch {
      return "upstream repository";
    }
  }
  if (from.includes("::") || from.includes("://")) return "upstream repository";
  return from.replace(/^[^@/:\\]+@(?=[^/:\\]+:)/, "");
}

/** A fork that changed upstream, as a sync reports it. */
export interface ForkUpdate {
  /** Where the fork came from: its source's id, or a credential-free repository label. */
  source: string;
  skill: string;
  files: string[];
}

/** Where a fork's upstream folder is now: the commit, and the folder at that commit. */
interface ForkHead {
  source: string;
  commit: string;
  team: boolean;
  dir: () => Promise<string>;
}

const FORK_TREE_VERSION = "v2:";

/**
 * Compares each fork's `base` with the skill's folder at the commit upstream has now, and records
 * what it found in `state.forks`. Returns the forks whose upstream moved since the last sync that
 * looked, so a sync says so once; `status` says it until the fork is merged. A fork of a git
 * source in the manifest reads the commit that source synced to, and keeps what was found before
 * when that source did not update this run. A full online sync also checks standalone Git forks
 * with known Git provenance. Legacy forks with ambiguous origins are not fetched automatically.
 */
export async function checkForks(
  places: Places,
  loaded: Plan,
  results: readonly { id: string; status: string; to?: string }[],
  state: State,
  cacheDir: string,
  fetchStandalone: boolean,
): Promise<{ updates: ForkUpdate[]; warnings: string[] }> {
  const updates: ForkUpdate[] = [];
  const warnings: string[] = [];
  const forks = (state.forks ??= {});
  const couldNotTell = (name: string, reason: string) =>
    warnings.push(`could not tell whether ${name} changed upstream since you forked it: ${reason}`);
  for (const name of Object.keys(forks)) if (!(name in loaded.root.forks)) delete forks[name];
  for (const [name, fork] of Object.entries(loaded.root.forks)) {
    if (nonGitFork(loaded, fork)) continue;
    let head: ForkHead;
    const source = forkGitSource(loaded, fork);
    if (source?.kind === "git") {
      const result = results.find((candidate) => candidate.id === source.id);
      if (!result?.to || result.status === "error") continue;
      head = {
        source: source.id,
        commit: result.to,
        team: source.via !== undefined,
        async dir() {
          const now = await fetchClone(
            places,
            gitUrl(source.git),
            source.ref,
            join(cacheDir, "git"),
            {
              offline: true,
            },
          );
          const dir = join(now.dir, fork.path);
          confine(places, now.dir, dir, "read it as the fork's upstream");
          return dir;
        },
      };
    } else {
      if (
        !fetchStandalone ||
        (fork.upstream !== "git" &&
          gitUrl(fork.from) === fork.from &&
          !isCommitRef(fork.base ?? ""))
      )
        continue;
      try {
        const upstream = await forkUpstream(places, fork);
        head = {
          source: forkRepositoryLabel(fork.from),
          commit: upstream.commit,
          team: false,
          dir: async () => upstream.dir,
        };
      } catch {
        couldNotTell(name, "could not fetch or read the upstream skill");
        continue;
      }
    }
    const known = forks[name];
    if (
      known &&
      known.base === fork.base &&
      known.upstream === head.commit &&
      known.tree.startsWith(FORK_TREE_VERSION)
    )
      continue;
    let files: string[] = [];
    let tree = FORK_TREE_VERSION;
    let legacyTree: string | undefined;
    // Without a base, nothing is known to be in common, so every upstream file counts as changed.
    if (fork.base === undefined || !head.commit.startsWith(fork.base.toLowerCase()))
      try {
        const base = await forkBase(places, fork, name, head.team);
        const dir = await head.dir();
        const upstream = hashDir(places, dir);
        const modes = executables(places, dir);
        const modeChanges = changedModes(base ? executables(places, base) : [], modes);
        const contentChanges = changedFiles(base ? hashDir(places, base) : {}, upstream);
        files = [...new Set([...contentChanges, ...modeChanges])].sort();
        tree += sha256(JSON.stringify([upstream, modes]));
        if (base === undefined || modeChanges.length === 0)
          legacyTree = sha256(JSON.stringify(upstream));
      } catch {
        couldNotTell(name, "could not compare the upstream skill with the recorded base");
        continue;
      }
    forks[name] = {
      ...(fork.base === undefined ? {} : { base: fork.base }),
      upstream: head.commit,
      tree,
      files,
    };
    // Said once for each new upstream version of the skill, not on every sync.
    if (
      files.length > 0 &&
      (!known || known.base !== fork.base || (known.tree !== tree && known.tree !== legacyTree))
    )
      updates.push({ source: head.source, skill: name, files });
  }
  return { updates, warnings };
}

/** What `status` says of forks that need a first merge or have upstream changes. */
export function forkLines(places: Places, state: State, loaded?: Plan): string[] {
  const forks = loaded?.root.forks;
  const mergeable = (name: string) =>
    loaded === undefined || (forks?.[name] !== undefined && !nonGitFork(loaded, forks[name]));
  const missing = Object.entries(forks ?? state.forks ?? {})
    .filter(([name, fork]) => fork.base === undefined && mergeable(name))
    .map(
      ([name]) =>
        `${name}: no recorded merge base; \`${places.program} diff ${name}\` / \`${places.program} merge ${name}\``,
    );
  const changed = Object.entries(state.forks ?? {})
    .filter(
      ([name, fork]) =>
        fork.base !== undefined &&
        fork.files.length > 0 &&
        mergeable(name) &&
        (forks === undefined || forks[name]?.base === fork.base),
    )
    .map(
      ([name]) =>
        `${name}: upstream changed since you forked it; \`${places.program} diff ${name}\` / \`${places.program} merge ${name}\``,
    );
  return [...missing, ...changed];
}

/**
 * The files of a merge's conflicts that are not resolved yet: they still hold git's markers, or
 * upstream's side still sits beside them as `<file>.upstream`.
 */
export function unresolvedFiles(conflict: {
  dir: string;
  files: readonly string[];
  markers?: Record<string, string>;
}): string[] {
  return conflict.files.filter((file) => {
    const path = join(conflict.dir, file);
    // A conflict git's markers can't show is open while the file merge put beside it is there.
    const marker = conflict.markers?.[file];
    if (marker !== undefined) return lstat(join(conflict.dir, marker)) !== undefined;
    if (lstat(`${path}.upstream`)) return true;
    try {
      if (!lstat(path)?.isFile()) return false;
      const text = readFileSync(path, "utf8");
      return /^<<<<<<< local\r?$/m.test(text) && /^>>>>>>> upstream\r?$/m.test(text);
    } catch {
      return false;
    }
  });
}

/** What `status` and a sync say of each skill a merge left conflicts in. */
export function conflictLines(places: Places, state: State): string[] {
  return Object.entries(state.conflicts ?? {}).flatMap(([name, conflict]) => {
    const files = unresolvedFiles(conflict);
    return files.length === 0
      ? []
      : [
          `${name}: unresolved merge conflicts in ${files.join(", ")} (${tildify(conflict.dir)}); resolve them, then run \`${places.program} merge ${name}\``,
        ];
  });
}

/** A vendored skill's or file's pending update against the copy in use, or else its local edits. */
function diffVendored(
  places: Places,
  state: State,
  source: Source,
  located: Pick<Located, "name" | "item">,
): Promise<string> {
  const { records, key, store, label } = kept(places, state, source, located);
  if (Object.hasOwn(records.pending, key))
    return diffDirs(
      places,
      label,
      { dir: store.live, label: "local" },
      { dir: store.upstream, label: "upstream" },
    );
  return diffDirs(
    places,
    label,
    { dir: store.base, label: "upstream" },
    { dir: store.live, label: "local" },
  );
}

/** `diff <skill>`: local edits against upstream, or a pending update against what is installed. */
export async function diffSkill(places: Places, plan: Plan, typed: string): Promise<string> {
  const { loaded, state, source, name, fork, item } = await locate(places, plan, typed);
  if (fork) {
    gitFork(places, loaded, name, fork.fork);
    const upstream = await forkUpstream(places, fork.fork);
    const local = linkedDir(state, name);
    return diffDirs(
      places,
      name,
      { dir: upstream.dir, label: "upstream" },
      { dir: local, label: "local" },
    );
  }
  if (!isVendored(source))
    throw new UserError(
      `${name} comes from ${source.id}, a folder you edit in place; use git there`,
    );
  return diffVendored(places, state, source, { name, item });
}

/**
 * `diff`: every update a source is holding, as the last sync left them. A vendored
 * source holds skills one by one; a working clone in review mode holds the commits it has not
 * merged from its upstream branch.
 */
export async function diffPending(places: Places, loaded: Plan): Promise<string> {
  const state = loadState(places);
  const parts: string[] = [];
  for (const source of loaded.sources) {
    if (isVendored(source)) {
      for (const name of Object.keys(state.sources[source.id]?.pending ?? {}).sort())
        parts.push(await diffVendored(places, state, source, { name }));
      for (const [name, files] of Object.entries(state.sources[source.id]?.files ?? {})) {
        const kind = ITEM_KINDS.find((known) => known === name);
        if (kind === undefined) continue;
        for (const key of Object.keys(files.pending).sort())
          parts.push(
            await diffVendored(places, state, source, {
              name: `${kind}/${itemPath(key)}`,
              item: { kind, key },
            }),
          );
      }
    } else if (source.kind === "clone" && source.update === "review" && existsSync(source.path)) {
      const run = await git(["-c", "core.quotepath=off", "diff", "--no-color", "HEAD", "@{u}"], {
        cwd: source.path,
        allowFail: true,
      });
      if (run.code === 0) parts.push(run.stdout);
    }
  }
  return parts.join("");
}

interface MergeResult {
  merged: string[];
  conflicts: string[];
  /** For each conflict git's markers can't show, the file merge wrote beside it, relative to the copy. */
  markers?: Record<string, string>;
  /** The conflicts an earlier merge left were resolved, and this merge recorded that. */
  resolved?: boolean;
}

/** A file in one tree of a merge: its bytes, or the target of a link, which merge never follows. */
type Content = Buffer | { link: string };

const sameContent = (a: Content | undefined, b: Content | undefined) => {
  if (a === undefined || b === undefined) return a === b;
  if (Buffer.isBuffer(a) || Buffer.isBuffer(b))
    return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b);
  return a.link === b.link;
};

/** The first of `file`'s folders under `dir` that is a link, `/`-separated, or undefined. */
function linkedFolder(dir: string, file: string): string | undefined {
  const parts = file.split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const folder = parts.slice(0, i).join("/");
    if (lstat(join(dir, folder))?.isSymbolicLink()) return folder;
  }
  return undefined;
}

/** Whether git takes `data` for binary: a NUL byte in its first 8000 bytes. */
const binary = (data: Buffer) => data.subarray(0, 8000).includes(0);

/** `file` in the tree `dir`, read without following a link; one inside a linked folder reads as that link. */
function readContent(dir: string, file: string): Content | undefined {
  const folder = linkedFolder(dir, file);
  if (folder !== undefined) return { link: readlinkSync(join(dir, folder)) };
  const path = join(dir, file);
  const stat = lstat(path);
  if (stat?.isSymbolicLink()) return { link: readlinkSync(path) };
  return stat?.isFile() ? readFileSync(path) : undefined;
}

function writeMergeFile(path: string, content: Buffer, bits: number, flag: "w" | "wx") {
  if (bits === 0) {
    writeFileSync(path, content, { flag });
    return;
  }
  const fd = openSync(path, flag);
  try {
    writeFileSync(fd, content);
    fchmodSync(fd, (fstatSync(fd).mode & 0o666) | bits);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes upstream's side of a conflict beside the local file, at `<file>.upstream`, or
 * `<file>.upstream.<n>` when that is taken: created, never overwritten, and never through a link.
 */
function writeSidecar(target: string, content: Buffer, suffix = ".upstream", bits = 0): string {
  for (let n = 0; ; n++) {
    const path = n === 0 ? `${target}${suffix}` : `${target}${suffix}.${n}`;
    try {
      writeMergeFile(path, content, bits, "wx");
      return path;
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
    }
  }
}

const mergeExecuteBits = (entry: Stats | undefined) =>
  process.platform !== "win32" && entry?.isFile() ? entry.mode & 0o111 : 0;

/** A tree read for a merge: its entries, content hashes and executable bits, by path. */
type Snapshot = ReturnType<typeof mergeSnapshot>;

function mergeSnapshot(places: Places, dir: string | undefined) {
  const entries = new Map<string, Dirent>();
  const hashes: ReturnType<typeof hashDir> = dir === undefined ? {} : hashDir(places, dir, entries);
  const modes = new Map<string, number>();
  if (dir !== undefined && process.platform !== "win32") {
    for (const [path, entry] of entries) {
      if (!entry.isFile()) continue;
      const bits = mergeExecuteBits(lstat(join(dir, path)));
      if (bits !== 0) modes.set(path, bits);
    }
  }
  return { entries, hashes, modes };
}

const mergeScratchPrefix = (places: Places, live: string) =>
  `.${places.program}-merge-${sha256(basename(live))}-`;
const savedMergeUnit = (scratch: string) => join(scratch, "previous", "unit");
const mergeIncoming = (scratch: string) => join(scratch, "incoming");
const mergeIdentity = (entry: Stats) => `${entry.dev}:${entry.ino}:${entry.birthtimeMs}`;

const mergeInventory = ({ entries, hashes, modes }: ReturnType<typeof mergeSnapshot>) =>
  [...entries]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, dirent]) => {
      const entry = [path, dirent.isDirectory(), hashes[path]] as const;
      const bits = modes.get(path);
      return bits === undefined ? entry : ([...entry, bits] as const);
    });
const mergeFingerprint = (snapshot: ReturnType<typeof mergeSnapshot>) =>
  sha256(JSON.stringify(mergeInventory(snapshot)));

/** Preserve an ambiguous directory, or remove it only if the filesystem confirms it is empty. */
function preserveUnconfirmedDirectory(places: Places, target: string) {
  const backupRoot = placePaths(places).backup();
  mkdirSync(backupRoot, { recursive: true });
  const backup = mkdtempSync(join(backupRoot, "merge-unconfirmed-"));
  const preserved = join(backup, basename(target));
  try {
    renameSync(target, preserved);
  } catch (error) {
    rmdirSync(backup);
    if (isErrno(error, "EXDEV")) {
      try {
        rmdirSync(target);
        return;
      } catch (removeError) {
        throw new Error(`cannot preserve ${target} across filesystems; left it in place`, {
          cause: removeError,
        });
      }
    }
    throw new Error(`cannot move ${target} safely to ${preserved}; left it in place`, {
      cause: error,
    });
  }
  process.stderr.write(`merge: preserving unconfirmed directory ${target} at ${preserved}\n`);
}

/** An entry the merge itself just made or read, so its absence means another process moved it. */
function lstatMade(path: string) {
  const entry = lstat(path);
  if (entry === undefined) throw new Error(`${path} disappeared during the merge`);
  return entry;
}

/** Fill an empty or partially installed unit, accepting only entries made by this transaction. */
function publishMergeUnit(places: Places, scratch: string, unit: string, target: string) {
  const dirs = join(scratch, "dirs");
  mkdirSync(dirs, { recursive: true });
  const put = (from: string, to: string) => {
    const entry = lstatMade(from);
    let dest = lstat(to);
    const occupied = () => new Error(`${to} is occupied by another entry`);
    if (!entry.isDirectory()) {
      if (dest === undefined) linkSync(from, to);
      else if (mergeIdentity(dest) !== mergeIdentity(entry)) throw occupied();
      return;
    }
    const record = join(dirs, sha256(relative(unit, from)));
    const intent = `${record}.creating`;
    if (dest?.isDirectory() && !existsSync(record) && existsSync(intent)) {
      if (readdirSync(to).length > 0) throw occupied();
      preserveUnconfirmedDirectory(places, to);
      dest = undefined;
    }
    if (dest === undefined) {
      if (existsSync(record)) throw occupied();
      writeFileSync(intent, "");
      try {
        mkdirSync(to, { mode: 0o700 });
      } catch (error) {
        rmSync(intent);
        throw error;
      }
      const temporary = `${record}.tmp`;
      writeFileSync(temporary, mergeIdentity(lstatMade(to)));
      renameSync(temporary, record);
    } else if (
      !dest.isDirectory() ||
      !existsSync(record) ||
      readFileSync(record, "utf8") !== mergeIdentity(dest)
    ) {
      throw occupied();
    }
    const children = new Set(readdirSync(from));
    if (readdirSync(to).some((name) => !children.has(name))) throw occupied();
    for (const name of children) put(join(from, name), join(to, name));
    chmodSync(to, entry.mode & 0o7777);
  };
  put(unit, target);
}

function cleanMergeScratch(scratch: string) {
  function makeRemovable(dir: string) {
    const entry = lstat(dir);
    if (!entry?.isDirectory()) return;
    if ((entry.mode & 0o700) !== 0o700) chmodSync(dir, entry.mode | 0o700);
    for (const name of readdirSync(dir)) makeRemovable(join(dir, name));
  }
  makeRemovable(scratch);
  rmSync(scratch, { recursive: true, force: true });
}

/** The inventory `retireMergeScratch` wrote to its `retired` file before it started deleting. */
function recordedInventory(text: string): ReturnType<typeof mergeInventory> {
  return JSON.parse(text);
}

function retireMergeScratch(
  places: Places,
  scratch: string,
  original?: ReturnType<typeof mergeSnapshot>,
) {
  const done = join(scratch, "retired");
  const saved = savedMergeUnit(scratch);
  const previous = dirname(saved);
  if (original !== undefined) {
    writeFileSync(`${done}.tmp`, JSON.stringify(mergeInventory(original)));
    renameSync(`${done}.tmp`, done);
  }
  if (lstat(previous) !== undefined) {
    const recorded = readFileSync(done, "utf8");
    const expected = new Map<string, string>(
      recorded ? recordedInventory(recorded).map((entry) => [entry[0], JSON.stringify(entry)]) : [],
    );
    const changed = () =>
      new UserError(
        `merge: cannot retire a changed saved original; previous copy kept at ${saved}. Reconcile the copies, then move the recovery folder ${scratch} aside and retry.`,
      );
    const remaining = mergeInventory(mergeSnapshot(places, previous));
    if (remaining.some((entry) => expected.get(entry[0]) !== JSON.stringify(entry)))
      throw changed();
    for (const [path, directory] of remaining) {
      if (!directory) continue;
      const folder = join(previous, path);
      const entry = lstat(folder);
      if (!entry?.isDirectory()) throw changed();
      if ((entry.mode & 0o700) !== 0o700) chmodSync(folder, entry.mode | 0o700);
    }
    for (const [path, directory, hash, bits = 0] of remaining.reverse()) {
      const target = join(previous, path);
      if (directory) rmdirSync(target);
      else {
        const entry = lstat(target);
        const current = entry?.isSymbolicLink()
          ? sha256(`link:${readlinkSync(target)}`)
          : entry?.isFile()
            ? sha256(readFileSync(target))
            : undefined;
        if (
          entry === undefined ||
          current !== hash ||
          entry.isDirectory() ||
          mergeExecuteBits(entry) !== bits
        )
          throw changed();
        unlinkSync(target);
      }
    }
    rmdirSync(previous);
  }
  for (const name of readdirSync(scratch)) {
    if (name !== "retired" && name !== "previous") cleanMergeScratch(join(scratch, name));
  }
  rmSync(done);
  rmdirSync(scratch);
}

/** An approved publication is resumed; an unapproved move is restored, never overwritten. */
function finishMergeUnit(places: Places, scratch: string, target: string) {
  const saved = savedMergeUnit(scratch);
  const publishing = join(scratch, "publish");
  let original: ReturnType<typeof mergeSnapshot>;
  try {
    if (existsSync(publishing)) {
      const incoming = mergeIncoming(scratch);
      const next = join(incoming, "next");
      // Written by `replaceMergeUnit` as `ready`, then renamed to `publish`.
      const expected: { incoming?: string; previous?: string } = JSON.parse(
        readFileSync(publishing, "utf8"),
      );
      const checkPrevious = () => {
        const snapshot = mergeSnapshot(places, dirname(saved));
        if (mergeFingerprint(snapshot) !== expected.previous)
          throw new Error("the saved original no longer matches the publication approval");
        return snapshot;
      };
      const check = () => {
        if (mergeFingerprint(mergeSnapshot(places, incoming)) !== expected.incoming)
          throw new Error("the published files changed");
      };
      checkPrevious();
      check();
      if (lstat(next) !== undefined) publishMergeUnit(places, scratch, next, target);
      else if (lstat(target) !== undefined)
        throw new Error(`${target} is occupied by another entry`);
      check();
      original = checkPrevious();
    } else {
      if (lstat(saved) !== undefined) publishMergeUnit(places, scratch, saved, target);
      original = mergeSnapshot(places, dirname(saved));
    }
  } catch (error) {
    throw new UserError(
      `merge: could not finish replacing ${target} (${errorMessage(error)}); ${lstat(saved) ? `previous copy kept at ${saved}. Reconcile the copies, then move the recovery folder ${scratch} aside and retry.` : `move the recovery folder ${scratch} aside and retry.`}`,
    );
  }
  retireMergeScratch(places, scratch, original);
}

function lstatMergeScratch(scratch: string) {
  try {
    return lstat(scratch);
  } catch (error) {
    if (isErrno(error, "ENOTDIR")) return undefined;
    throw error;
  }
}

export function activeMergeRecovery(places: Places, live: string): string | undefined {
  const scratch = readMergeRecoveryPointer(mergeRecoveryPointer(places, realpathSync(live)));
  return scratch !== undefined && lstatMergeScratch(scratch) !== undefined ? scratch : undefined;
}

/** Recover before hashing; fallback workspaces beside the target are excluded from skill copies. */
function recoverMergeUnit(places: Places, live: string, dryRun: boolean) {
  const pointer = mergeRecoveryPointer(places, live);
  const scratch = readMergeRecoveryPointer(pointer);
  if (scratch === undefined) return;
  const scratchParent = dirname(scratch);
  const besideLive = scratchParent === dirname(live);
  if (!isMergeScratch(places, basename(scratch)) || (!besideLive && !inside(live, scratchParent))) {
    throw new UserError(`merge: invalid recovery pointer at ${pointer}`);
  }
  const entry = lstatMergeScratch(scratch);
  if (entry && !besideLive && realpathSync(scratchParent) !== scratchParent) {
    throw new UserError(`merge: invalid recovery pointer at ${pointer}`);
  }
  if (entry?.isDirectory()) {
    const saved = savedMergeUnit(scratch);
    if (existsSync(join(scratch, "retired"))) {
      if (!dryRun) retireMergeScratch(places, scratch);
    } else if (lstat(saved) || existsSync(join(scratch, "publish"))) {
      const root = readFileSync(join(scratch, "target"), "utf8");
      const target = join(live, root);
      if (
        dryRun ||
        target === live ||
        relative(live, target).split(sep).join("/") !== root ||
        !inside(live, target) ||
        (scratchParent !== dirname(live) && scratchParent !== dirname(target)) ||
        linkedFolder(live, root) !== undefined
      ) {
        throw new UserError(
          `merge: interrupted replacement of ${target}; recovery folder ${scratch}${dryRun ? "; rerun without --dry-run to recover" : ""}`,
        );
      }
      finishMergeUnit(places, scratch, target);
    } else if (!dryRun) retireMergeScratch(places, scratch, mergeSnapshot(places, dirname(saved)));
  }
  if (!dryRun) {
    rmSync(mergeWorkspaceReceipt(places, scratch), { force: true });
    rmSync(pointer, { force: true });
  }
}

function makeMergeScratch(places: Places, live: string, targetParent: string) {
  const parent = dirname(live);
  const prefix = mergeScratchPrefix(places, live);
  if (statSync(parent).dev === statSync(targetParent).dev) {
    try {
      return mkdtempSync(join(parent, prefix));
    } catch (error) {
      if (!isErrno(error, "EACCES") && !isErrno(error, "EPERM") && !isErrno(error, "EROFS"))
        throw error;
    }
  }
  return mkdtempSync(join(targetParent, prefix));
}

/** Stage the replacement, then check the old unit after moving it aside and before discarding it. */
function replaceMergeUnit(
  places: Places,
  live: string,
  root: string,
  stage: (next: string) => void,
  unchanged: (old: ReturnType<typeof mergeSnapshot>) => boolean,
): boolean {
  const target = join(live, root);
  mkdirSync(dirname(target), { recursive: true });
  const pointer = mergeRecoveryPointer(places, live);
  mkdirSync(dirname(pointer), { recursive: true });
  const scratch = makeMergeScratch(places, live, dirname(target));
  const previous = join(scratch, "previous");
  const saved = savedMergeUnit(scratch);
  const incoming = mergeIncoming(scratch);
  const next = join(incoming, "next");
  try {
    registerMergeWorkspace(places, scratch, pointer);
    writeFileSync(`${pointer}.tmp`, scratch);
    renameSync(`${pointer}.tmp`, pointer);
    writeFileSync(join(scratch, "target"), root);
    mkdirSync(incoming);
    stage(next);
    mkdirSync(previous);
    if (lstat(target) !== undefined) {
      try {
        renameSync(target, saved);
      } catch (error) {
        if (isErrno(error, "ENOENT")) return false;
        throw error;
      }
    }
    const original = mergeSnapshot(places, previous);
    if (!unchanged(original) || lstat(target) !== undefined) return false;
    writeFileSync(
      join(scratch, "ready"),
      JSON.stringify({
        incoming: mergeFingerprint(mergeSnapshot(places, incoming)),
        previous: mergeFingerprint(original),
      }),
    );
    renameSync(join(scratch, "ready"), join(scratch, "publish"));
    return true;
  } finally {
    finishMergeUnit(places, scratch, target);
    rmSync(mergeWorkspaceReceipt(places, scratch), { force: true });
    rmSync(pointer, { force: true });
  }
}

/** One folder's three-way merge while it runs: the three trees as snapshots, and what was found. */
interface MergeState {
  places: Places;
  live: string;
  /** `live` with links resolved, which the scratch folder and recovery pointer are keyed by. */
  realLive: string;
  base: string | undefined;
  upstream: string;
  dryRun: boolean;
  local: Snapshot;
  previous: Snapshot;
  next: Snapshot;
  result: MergeResult;
  markers: Record<string, string>;
}

/**
 * Groups the paths that are a file on one side and a folder on another, with everything under
 * them, by the topmost such path, and takes the grouped paths but the topmost out of `files`.
 */
function groupCollisions(state: MergeState, files: Set<string>): Map<string, string[]> {
  const { local, previous, next } = state;
  const collisions = new Set(
    [...files].filter((file) =>
      [local, previous, next].some(({ entries }) => entries.get(file)?.isDirectory()),
    ),
  );
  const groups = new Map<string, string[]>();
  if (collisions.size === 0) return groups;
  const paths = new Set([
    ...local.entries.keys(),
    ...previous.entries.keys(),
    ...next.entries.keys(),
  ]);
  for (const path of paths) {
    let root: string | undefined;
    for (let ancestor = path; ancestor !== "."; ancestor = posix.dirname(ancestor)) {
      if (collisions.has(ancestor)) root = ancestor;
    }
    if (root === undefined) continue;
    const group = groups.get(root);
    if (group === undefined) groups.set(root, [path]);
    else group.push(path);
    if (path !== root) files.delete(path);
  }
  return groups;
}

/** The files only whose executable bit changed upstream, which merge by copying the bit. */
function modeOnlyFiles(
  state: MergeState,
  files: ReadonlySet<string>,
  groups: ReadonlyMap<string, string[]>,
): Set<string> {
  const { base, upstream, previous, next } = state;
  if (base === undefined) return new Set();
  return new Set(
    changedModes([...previous.modes.keys()], [...next.modes.keys()]).filter((file) => {
      if (!files.has(file) || groups.has(file)) return false;
      const incoming = readContent(upstream, file);
      return Buffer.isBuffer(incoming) && sameContent(incoming, readContent(base, file));
    }),
  );
}

function mergeMode(state: MergeState, file: string, validateOnly: boolean) {
  if (!copyExecuteBits(state.upstream, state.live, file, validateOnly))
    throw new UserError(
      `cannot merge the executable bit for ${file}: restore the local path to a regular file and retry`,
    );
}

/** What goes beside a conflicted file, and the suffix of its name. */
function conflictSidecar(
  program: string,
  file: string,
  folder: string | undefined,
  upstream: Content | "folder" | undefined,
  bits: number,
): { content: Buffer; suffix: string; bits: number } {
  const note = (text: string, suffix: string) => ({ content: Buffer.from(text), suffix, bits: 0 });
  if (folder !== undefined)
    return note(
      `upstream changed ${file}, which is inside ${folder}, a link here; ${program} does not write through links. Bring in upstream's change by hand, then delete this file and run \`${program} merge\` again.\n`,
      ".upstream-conflict",
    );
  if (upstream === undefined)
    return note(
      `upstream deleted ${file}, which you changed. Keep your copy or delete it, then delete this file and run \`${program} merge\` again.\n`,
      ".upstream-deleted",
    );
  if (upstream === "folder")
    return note(
      `upstream turned ${file} into a folder, and you changed it. Bring in upstream's ${file}/ by hand, then delete this file and run \`${program} merge\` again.\n`,
      ".upstream-conflict",
    );
  const content = Buffer.isBuffer(upstream)
    ? upstream
    : Buffer.from(`upstream has a link here, to ${upstream.link}\n`);
  return { content, suffix: ".upstream", bits };
}

/**
 * A conflict git's markers can't show: upstream's side goes beside the local file, as
 * `<file>.upstream` (a link's as a note of its target), or a note that upstream deleted it. A file
 * in a linked folder gets its note beside that folder, since merge never writes through a link.
 */
function recordConflict(
  state: MergeState,
  file: string,
  upstream: Content | "folder" | undefined,
  bits = 0,
) {
  const { places, live, dryRun, result, markers } = state;
  result.conflicts.push(file);
  if (dryRun) return;
  const folder = linkedFolder(live, file);
  const at = join(live, folder ?? file);
  mkdirSync(dirname(at), { recursive: true });
  const sidecar = conflictSidecar(places.program, file, folder, upstream, bits);
  const written = writeSidecar(at, sidecar.content, sidecar.suffix, sidecar.bits);
  markers[file] = relative(live, written).split(sep).join("/");
}

const sameFile = (left: Snapshot, right: Snapshot, path: string) =>
  left.hashes[path] === right.hashes[path] && left.modes.get(path) === right.modes.get(path);

/** Whether the unit's local files are the ones `old`, the saved original, holds. */
function savedUnitMatches(
  state: MergeState,
  root: string,
  localPaths: readonly string[],
  old: Snapshot,
) {
  const { local } = state;
  return (
    old.entries.size === localPaths.length &&
    localPaths.every((path) => {
      const saved = `unit${path.slice(root.length)}`;
      const entry = old.entries.get(saved);
      return (
        (local.entries.get(path)?.isDirectory() ? entry?.isDirectory() : entry?.isFile()) &&
        old.hashes[saved] === local.hashes[path] &&
        old.modes.get(saved) === local.modes.get(path)
      );
    })
  );
}

/**
 * Replaces the unit at `root` with upstream's when the local copy has no edits in it and upstream's
 * holds only plain files, and is a conflict on `root` otherwise.
 */
function mergeUnit(state: MergeState, root: string, paths: string[]) {
  const { places, live, realLive, upstream, dryRun, local, previous, next, result } = state;
  const sameUnit = (left: Snapshot, right: Snapshot) =>
    paths.every((path) => sameFile(left, right, path));
  if (sameUnit(next, previous) || sameUnit(local, next)) return;
  const incoming = paths
    .filter((path) => next.hashes[path] !== undefined)
    .map((file) => ({ file, content: readContent(upstream, file) }));
  const plain = incoming.flatMap(({ file, content }) =>
    Buffer.isBuffer(content) ? [{ file, content }] : [],
  );
  const upstreamConflict = () =>
    recordConflict(
      state,
      root,
      next.entries.get(root)?.isDirectory() ? "folder" : readContent(upstream, root),
      next.modes.get(root),
    );
  const localEntries = paths.filter((path) => local.entries.has(path));
  if (
    !sameUnit(local, previous) ||
    localEntries.some((path) => {
      const entry = local.entries.get(path);
      return entry !== undefined && !entry.isFile() && !entry.isDirectory();
    }) ||
    linkedFolder(live, root) !== undefined ||
    plain.length !== incoming.length
  ) {
    upstreamConflict();
    return;
  }
  if (!dryRun) {
    const replaced = replaceMergeUnit(
      places,
      realLive,
      root,
      (staged) => {
        if (next.entries.get(root)?.isDirectory()) mkdirSync(staged);
        for (const { file, content } of plain) {
          const path = join(staged, file.slice(root.length));
          mkdirSync(dirname(path), { recursive: true });
          writeMergeFile(path, content, next.modes.get(file) ?? 0, "w");
        }
      },
      (old) => savedUnitMatches(state, root, localEntries, old),
    );
    if (!replaced) {
      upstreamConflict();
      return;
    }
  }
  const changed = paths.filter((file) => !sameFile(previous, next, file));
  result.merged.push(...changed.sort());
}

/** Merges the text `local` of `file` with upstream's through `git merge-file`, which marks conflicts. */
async function mergeText(state: MergeState, file: string, base: Buffer, upstream: Buffer) {
  const { places, live, dryRun, result } = state;
  const scratch = mkdtempSync(join(tmpdir(), `${places.program}-merge-`));
  try {
    writeFileSync(join(scratch, "base"), base);
    writeFileSync(join(scratch, "upstream"), upstream);
    // -p prints the merge instead of writing it into the local file.
    const merge = await git(
      [
        "merge-file",
        ...(dryRun ? ["-p"] : []),
        "-L",
        "local",
        "-L",
        "base",
        "-L",
        "upstream",
        join(live, file),
        join(scratch, "base"),
        join(scratch, "upstream"),
      ],
      { allowFail: true },
    );
    if (merge.code === 0) result.merged.push(file);
    else if (merge.code !== null && merge.code > 0 && merge.code < 128) {
      // Each conflict is a hunk with git's markers in the file.
      if (dryRun || unresolvedFiles({ dir: live, files: [file] }).length > 0)
        result.conflicts.push(file);
      else recordConflict(state, file, upstream);
    } else if (merge.code !== null && merge.code >= 128) recordConflict(state, file, upstream);
    else throw new UserError(`git merge-file ${file}: ${merge.stderr.trim()}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const isPlain = (content: Content | undefined): content is Buffer | undefined =>
  content === undefined || Buffer.isBuffer(content);

/** One path that is a file, a link or absent on every side. */
async function mergeFile(state: MergeState, file: string) {
  const { live, base, upstream, dryRun, result } = state;
  const b = base === undefined ? undefined : readContent(base, file);
  const u = readContent(upstream, file);
  if (sameContent(u, b)) return;
  const l = readContent(live, file);
  if (sameContent(l, u)) return;
  if (!isPlain(b) || !isPlain(l) || !isPlain(u)) {
    recordConflict(state, file, u);
    return;
  }
  if (sameContent(l, b)) {
    const target = join(live, file);
    if (!dryRun) {
      if (u === undefined) rmSync(target, { force: true });
      else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, u);
      }
    }
    result.merged.push(file);
    return;
  }
  if (l === undefined || u === undefined || (base !== undefined && b === undefined)) {
    // Added or deleted on one side and changed on the other: keep the local file, put upstream's
    // beside it, or a note that upstream deleted it.
    recordConflict(state, file, u);
    return;
  }
  const baseBytes = b ?? Buffer.alloc(0);
  if (
    (base === undefined && (l.length === 0 || u.length === 0)) ||
    [l, baseBytes, u].some(binary)
  ) {
    recordConflict(state, file, u);
    return;
  }
  await mergeText(state, file, baseBytes, u);
}

/**
 * Three-way merge of one folder: `base` to `upstream` changes applied onto `live`, file by file,
 * except that a path that is a file on one side and a folder on another merges as one unit with
 * what is under it.
 * Links are compared by their targets and never followed, read through or written: a file that is
 * a link, or sits in a linked folder, on any side, and changed upstream, is a conflict. Without
 * a base, merge shared text files against empty content, but report empty versus nonempty as a
 * conflict rather than treating the empty side as unchanged. A dry run writes nothing.
 */
async function mergeTrees(
  places: Places,
  live: string,
  base: string | undefined,
  upstream: string,
  dryRun: boolean,
): Promise<MergeResult> {
  const realLive = existsSync(live) ? realpathSync(live) : live;
  recoverMergeUnit(places, realLive, dryRun);
  const state: MergeState = {
    places,
    live,
    realLive,
    base,
    upstream,
    dryRun,
    local: mergeSnapshot(places, live),
    previous: mergeSnapshot(places, base),
    next: mergeSnapshot(places, upstream),
    result: { merged: [], conflicts: [] },
    markers: {},
  };
  const { local, previous, next, result, markers } = state;
  const files = new Set([
    ...Object.keys(local.hashes),
    ...Object.keys(previous.hashes),
    ...Object.keys(next.hashes),
  ]);
  const groups = groupCollisions(state, files);
  const modeOnly = modeOnlyFiles(state, files, groups);
  for (const file of modeOnly) mergeMode(state, file, true);
  if (!dryRun) for (const file of modeOnly) mergeMode(state, file, false);
  for (const file of [...files].sort()) {
    const group = groups.get(file);
    if (modeOnly.has(file)) result.merged.push(file);
    else if (group !== undefined) mergeUnit(state, file, group);
    else await mergeFile(state, file);
  }
  if (Object.keys(markers).length > 0) result.markers = markers;
  return result;
}

/** `merge <skill>`: brings upstream changes into an edited copy or a fork. */
export async function mergeSkill(
  places: Places,
  plan: Plan,
  typed: string,
  { dryRun = false, editForks }: { dryRun?: boolean; editForks: (change: ForkChange) => PlanEdit },
): Promise<MergeResult & { into: string; manifest?: { file: string; push: boolean } }> {
  const { loaded, state, source, name, fork, item } = await locate(places, plan, typed, {
    recover: true,
  });
  // An earlier merge's conflicts: resolved by hand now, or still in the way.
  const conflicts = state.conflicts;
  const earlier = conflicts?.[name];
  let resolved = false;
  if (conflicts && earlier) {
    const open = unresolvedFiles(earlier);
    if (open.length > 0)
      throw new UserError(
        `${name} still has merge conflicts in ${open.join(", ")} (${tildify(earlier.dir)}); resolve the markers (and remove the .upstream files), then run \`${places.program} merge ${name}\` again`,
      );
    resolved = true;
    if (!dryRun) {
      delete conflicts[name];
      saveState(places, state);
    }
  }
  /** Records the conflicts a merge left in `into`, which status, doctor and sync report. */
  const record = (result: MergeResult, into: string): MergeResult & { into: string } => {
    if (!dryRun && result.conflicts.length > 0) {
      (state.conflicts ??= {})[name] = {
        dir: into,
        files: result.conflicts,
        ...(result.markers ? { markers: result.markers } : {}),
      };
      saveState(places, state);
    }
    return { ...result, ...(resolved ? { resolved } : {}), into };
  };
  if (fork) {
    gitFork(places, loaded, name, fork.fork);
    const head = await forkUpstream(places, fork.fork);
    const live = linkedDir(state, name);
    if (source.kind === "clone") confine(places, source.path, live, "merge into it");
    // Where the new base is recorded, checked before the merge touches a file.
    const edit = editForks({ key: fork.key, base: head.commit });
    edit.check();
    const base = await forkBase(places, fork.fork, fork.key);
    const result = await mergeTrees(places, live, base, head.dir, dryRun);
    if (!dryRun) edit.save();
    return { ...record(result, live), manifest: { file: edit.file, push: edit.push } };
  }
  if (!isVendored(source))
    throw new UserError(
      `${name} comes from ${source.id}, a folder you edit in place; use git there`,
    );
  const { records, key, store } = kept(places, state, source, { name, item });
  if (!existsSync(store.upstream)) {
    const live = existsSync(store.live) ? realpathSync(store.live) : undefined;
    const recovering = live !== undefined && activeMergeRecovery(places, live) !== undefined;
    if (live !== undefined) recoverMergeUnit(places, live, dryRun);
    if (resolved || recovering) return record({ merged: [], conflicts: [] }, store.live);
    throw new UserError(
      `${name} has no upstream change to merge; \`${places.program} sync\` fetches one`,
    );
  }
  const hashes = hashDir(places, store.upstream);
  const pending = pendingGitBase(records.pending[key], hashes);
  const result = await mergeTrees(places, store.live, store.base, store.upstream, dryRun);
  if (dryRun) return { ...result, ...(resolved ? { resolved } : {}), into: store.live };
  copyDir(places, store.upstream, store.base);
  records.skills[key] = {
    ...records.skills[key],
    hashes,
    ...(source.kind === "git" ? { path: pending?.path, commit: pending?.commit ?? null } : {}),
  };
  rmSync(store.upstream, { recursive: true, force: true });
  delete records.pending[key];
  saveState(places, state);
  return record(result, store.live);
}

/** What `fork` did, or would do in a dry run. */
interface Forked {
  name: string;
  /** The copy the program kept, which moves into the personal source. */
  from: string;
  to: string;
  fork: Fork;
  manifest: { file: string; push: boolean };
}

/** `fork <skill>`: moves a vendored skill into the personal repository and records where it came from. */
export async function forkSkill(
  places: Places,
  plan: Plan,
  typed: string,
  { dryRun = false, editForks }: { dryRun?: boolean; editForks: (change: ForkChange) => PlanEdit },
): Promise<Forked> {
  const { loaded, state, source, name } = await locate(places, plan, typed);
  if (!isVendored(source)) throw new UserError(`${name} already lives in ${source.id}`);
  if (source.kind !== "git")
    throw new UserError(
      `fork follows a skill's upstream through its git history, and ${source.id} is ${source.kind === "npm" ? "an npm package" : "an index site"}, which has none. To edit ${name} where it is, edit it in place: sync keeps your edits and holds upstream changes for \`${places.program} merge ${name}\``,
    );
  const personal = personalSource(loaded.sources);
  if (!personal)
    throw new UserError("no personal source: mark a git source with a path as `adopt: true`");
  const to = personalDestination(places, personal, name, "fork into it");
  if (lstat(to)) throw new UserError(`${tildify(to)} already exists`);
  const store = storePaths(placePaths(places).store(source.id), name);
  const sourceState = state.sources[source.id];
  if (!sourceState || !existsSync(store.live))
    throw new UserError(`${name} has no copy on this machine yet; run \`${places.program} sync\``);
  const recovery = activeMergeRecovery(places, store.live);
  if (recovery !== undefined)
    throw new UserError(
      `${name} has an interrupted merge at ${recovery}; run \`${places.program} merge ${name}\` before forking`,
    );
  const installed = sourceState.skills[name];
  if (existsSync(store.upstream)) {
    const pending = pendingGitBase(sourceState.pending[name], hashDir(places, store.upstream));
    if (!pending)
      throw new UserError(
        `cannot verify the pending git update of ${name}; run \`${places.program} sync\` online before forking`,
      );
    if (pending.path !== installed?.path)
      throw new UserError(
        `${name} moved upstream to ${pending.path}; run \`${places.program} merge ${name}\` before forking`,
      );
  }
  const base = installed?.commit === undefined ? sourceState.commit : installed.commit;
  if (!base || installed?.path === undefined)
    throw new UserError(
      `cannot verify the git base of ${name}; run \`${places.program} sync\` online before forking`,
    );
  const fork: Fork = {
    from: source.git,
    path: installed.path,
    base,
    upstream: "git",
  };
  const edit = editForks({
    name,
    fork,
    ...(source.origin === loaded.root.file ? { exclude: source.id } : {}),
  });
  // Check the plan takes the change before anything moves.
  edit.check();
  const manifest = { file: edit.file, push: edit.push };
  const result = { name, from: store.live, to, fork, manifest };
  if (dryRun) return result;
  copyDir(places, store.live, to);
  edit.save();
  // A remote manifest still names this store until its working-copy edit is pushed.
  // Keep the live snapshot and its state available to existing agent links meanwhile.
  if (manifest.push) return result;
  for (const dir of Object.values(store)) rmSync(dir, { recursive: true, force: true });
  delete sourceState.skills[name];
  delete sourceState.pending[name];
  saveState(places, state);
  return result;
}

/** `adopt <path>`: moves a hand-made skill folder into the personal repository. */
export async function adoptSkill(
  places: Places,
  loaded: Plan,
  path: string,
  { dryRun = false } = {},
): Promise<{ to: string; name: string }> {
  const stat = lstat(path);
  if (!stat?.isDirectory() || !existsSync(join(path, "SKILL.md")))
    throw new UserError(`${tildify(path)} is not a skill folder (a real folder with a SKILL.md)`);
  const personal = personalSource(loaded.sources);
  if (!personal)
    throw new UserError("no personal source: mark a git source with a path as `adopt: true`");
  const name = basename(path);
  const to = personalDestination(places, personal, name, "adopt into it");
  if (lstat(to)) throw new UserError(`${tildify(to)} already exists`);
  if (!dryRun) moveDir(places, path, to);
  return { to, name };
}
