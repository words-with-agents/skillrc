import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  type Dirent,
  type Stats,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sha256 } from "fleethosts/hash";
import { type Places, placePaths } from "fleethosts/places";
import { errorMessage } from "./errors.ts";

export type Hashes = Record<string, string>;

/**
 * An object keyed by names that come from folders, files or JSON. It has no prototype, so a name
 * such as `__proto__` or `constructor` is a key like any other, and a missing one reads undefined.
 */
export function dict<T>(entries: Iterable<readonly [string, T]> = []): Record<string, T> {
  const out: Record<string, T> = Object.create(null);
  for (const [key, value] of entries) out[key] = value;
  return out;
}

export const lstat = (path: string): Stats | undefined =>
  lstatSync(path, { throwIfNoEntry: false });

/** Cache a read only once both timestamps are old enough to distinguish a later write. */
export function fileStamp(path: string, { racyMs = 20 } = {}) {
  const cutoff = Date.now() - racyMs;
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return { stamp: "missing", settled: true };
  const { dev, ino, mode, size, mtimeNs, ctimeNs } = stat;
  return {
    stamp: `${dev}:${ino}:${mode}:${size}:${mtimeNs}:${ctimeNs}`,
    settled: Number(mtimeNs) / 1e6 < cutoff && Number(ctimeNs) / 1e6 < cutoff,
  };
}

const patterns = new Map<string, RegExp>();
/** `.<program>-<kind>-<rest>`, the program's name matched literally. */
const scratchName = (places: Places, kind: string, rest: string) => {
  const source = `^\\.${places.program.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")}-${kind}-${rest}$`;
  let pattern = patterns.get(source);
  if (!pattern) patterns.set(source, (pattern = new RegExp(source)));
  return pattern;
};

/** The scratch folder `merge` makes beside a live tree: `.<program>-merge-<sha256>-<6 characters>`. */
export const isMergeScratch = (places: Places, name: string) =>
  scratchName(places, "merge", "[a-f0-9]{64}-[a-zA-Z0-9]{6}").test(name);

export const mergeRecoveryPointer = (places: Places, live: string) =>
  join(placePaths(places).mergeRecovery(), sha256(live));
export const mergeWorkspaceReceipt = (places: Places, workspace: string) =>
  join(placePaths(places).mergeRecovery(), `workspace-${sha256(workspace)}`);

export function readMergeRecoveryPointer(pointer: string) {
  try {
    return readFileSync(pointer, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    throw new Error(`merge: cannot read recovery record ${pointer}; restore access and retry`, {
      cause: error,
    });
  }
}

export function registerMergeWorkspace(places: Places, workspace: string, pointer = "preserved") {
  const receipt = mergeWorkspaceReceipt(places, workspace);
  mkdirSync(dirname(receipt), { recursive: true });
  writeFileSync(receipt, pointer, { flag: "wx" });
}

function mergeWorkspaces(places: Places, root: string) {
  let realRoot: string | undefined;
  const unconfirmed = scratchName(places, "unconfirmed-directory", "[a-zA-Z0-9]{6}");
  return (path: string) => {
    const name = basename(path);
    const scratch = isMergeScratch(places, name);
    if (!scratch && !unconfirmed.test(name)) return false;
    const canonical = inside(root, path)
      ? join((realRoot ??= realpathSync(root)), relative(root, path))
      : path;
    const receipt = readMergeRecoveryPointer(mergeWorkspaceReceipt(places, canonical));
    if (receipt !== undefined) {
      if (receipt !== "preserved") readMergeRecoveryPointer(receipt);
      return true;
    }
    if (!scratch) return false;
    for (let ancestor = dirname(canonical); ; ancestor = dirname(ancestor)) {
      if (
        name.startsWith(`.${places.program}-merge-${sha256(basename(ancestor))}-`) &&
        readMergeRecoveryPointer(mergeRecoveryPointer(places, ancestor)) === canonical
      )
        return true;
      if (ancestor === dirname(ancestor)) return false;
    }
  };
}

/**
 * sha256 of every file under `dir`, keyed by `/`-separated relative path. Links hash their target
 * text. Folders named in `skip` are left out at any depth.
 */
export function hashDir(
  places: Places,
  dir: string,
  entries?: Map<string, Dirent>,
  skip?: ReadonlySet<string>,
): Hashes {
  const hashes = dict<string>();
  const excluded = mergeWorkspaces(places, dir);
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory() && (skip?.has(entry.name) || excluded(path))) continue;
      const key = relative(dir, path).split(sep).join("/");
      entries?.set(key, entry);
      if (entry.isDirectory()) walk(path);
      else if (entry.isSymbolicLink()) hashes[key] = sha256(`link:${readlinkSync(path)}`);
      else if (entry.isFile()) hashes[key] = sha256(readFileSync(path));
    }
  };
  if (existsSync(dir)) walk(dir);
  return sorted(hashes);
}

const sorted = (hashes: Hashes): Hashes =>
  dict(Object.entries(hashes).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Every file and link under `dir`, as `/`-separated relative paths. */
export function listFiles(places: Places, dir: string, skip?: ReadonlySet<string>): string[] {
  const files: string[] = [];
  const excluded = mergeWorkspaces(places, dir);
  const walk = (current: string, prefix: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const path = join(current, entry.name);
        if (!skip?.has(entry.name) && !excluded(path)) walk(path, `${prefix}${entry.name}/`);
      } else files.push(`${prefix}${entry.name}`);
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return files;
}

const runnable = (stat: Stats) => (stat.mode & 0o111) !== 0;

/**
 * Files under `dir` with an executable bit, as `/`-separated relative paths. Hashes hold content
 * only, so this is how a change to the bit alone shows. Windows keeps no such bit.
 */
export function executables(places: Places, dir: string): string[] {
  if (process.platform === "win32") return [];
  return listFiles(places, dir)
    .filter((rel) => {
      const stat = lstat(join(dir, rel));
      return stat?.isFile() === true && runnable(stat);
    })
    .sort();
}

/** Content hashes and executable paths of a directory tree, gathered in one walk. */
export interface TreeSnapshot {
  hashes: Hashes;
  executables: string[];
}

/** Single-pass `hashDir` + `executables` for a directory tree. */
export function dirSnapshot(places: Places, dir: string): TreeSnapshot {
  const hashes = dict<string>();
  const execs: string[] = [];
  const checkExec = process.platform !== "win32";
  const excluded = mergeWorkspaces(places, dir);
  const walk = (current: string, prefix: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory() && excluded(path)) continue;
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path, key);
      else if (entry.isSymbolicLink()) hashes[key] = sha256(`link:${readlinkSync(path)}`);
      else if (entry.isFile()) {
        hashes[key] = sha256(readFileSync(path));
        if (checkExec) {
          const stat = lstat(path);
          if (stat?.isFile() === true && runnable(stat)) execs.push(key);
        }
      }
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return { hashes: sorted(hashes), executables: execs.sort() };
}

/** Files executable in one list and not the other. */
export function changedModes(before: string[], after: string[]): string[] {
  const changed = new Set(before);
  for (const file of after) if (!changed.delete(file)) changed.add(file);
  return [...changed].sort();
}

/** Copies only execute bits, returning false if either path isn't a regular file. */
export function copyExecuteBits(from: string, to: string, file: string, dryRun = false): boolean {
  const parts = file.split("/");
  let path = to;
  for (const part of parts) {
    if (!lstat(path)?.isDirectory()) return false;
    path = join(path, part);
  }
  const dest = lstat(path);
  if (!dest?.isFile()) return false;
  const source = lstat(join(from, file));
  if (!source?.isFile()) return false;
  const mode = (dest.mode & 0o7666) | (source.mode & 0o111);
  if (!dryRun && mode !== (dest.mode & 0o7777)) chmodSync(path, mode);
  return true;
}

/** node:crypto, loaded on first use: the session hook and `list --json` never hash or make temporary names. */
const crypto = () => process.getBuiltinModule("node:crypto");

export { sha256 };

/** Keep links within a project portable when the project moves as a unit. */
export function projectLinks(project?: string) {
  const direct = new Map<string, boolean>();
  return (dir: string, target: string) => {
    if (
      !project ||
      process.platform === "win32" ||
      !inside(project, dir) ||
      !inside(project, target)
    )
      return target;
    // A linked parent can make ".." resolve from a different folder.
    if (!direct.has(dir)) direct.set(dir, realpathSync.native(dir) === resolve(dir));
    return direct.get(dir) ? relative(dir, target) || "." : target;
  };
}

/** Whether `path` is `root` or inside it. */
export const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/**
 * The same folder, also when one path reaches it another way: a Windows 8.3 name
 * (C:\Users\RUNNER~1), a subst drive or a link. A path that does not exist compares as written.
 */
export function samePath(a: string, b: string): boolean {
  const same = (x: string, y: string) =>
    process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
  if (same(resolve(a), resolve(b))) return true;
  const real = (path: string) => {
    try {
      return realpathSync.native(path);
    } catch {
      return resolve(path);
    }
  };
  return same(real(a), real(b));
}

/** Whether the `/`-separated `rel` under `root` is a link or sits in a folder that is one. */
export function linkOnPath(root: string, rel: string): boolean {
  let at = root;
  for (const part of rel.split("/")) {
    at = join(at, part);
    const stat = lstat(at);
    if (stat === undefined) return false;
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

/** A link an agent's copy of a skill leaves out, `/`-separated from the skill folder, and why. */
export interface DroppedLink {
  path: string;
  reason: "outside" | "nothing" | "loop" | "again";
}

/**
 * The most one skill's copy holds. Folder links that fan out to one another (four links per
 * folder, five deep) reach one file through a thousand paths, so a copy that followed each would
 * fill the disk; no skill is near these.
 */
export const SKILL_LIMITS = { files: 10_000, bytes: 200 * 1024 * 1024, depth: 32 };

/** A skill folder past `SKILL_LIMITS`. */
export class SkillTooLargeError extends Error {}

/** Counts what a copy of one skill would hold, and throws once it is past `SKILL_LIMITS`. */
export function skillBudget() {
  let files = 0;
  let bytes = 0;
  return {
    file(size: number) {
      files++;
      bytes += size;
      if (files > SKILL_LIMITS.files)
        throw new SkillTooLargeError(`it holds more than ${SKILL_LIMITS.files} files`);
      if (bytes > SKILL_LIMITS.bytes)
        throw new SkillTooLargeError(`it holds more than ${SKILL_LIMITS.bytes / 1024 / 1024} MB`);
    },
    depth(rel: string) {
      if (rel.split("/").length > SKILL_LIMITS.depth)
        throw new SkillTooLargeError(
          `it nests folders more than ${SKILL_LIMITS.depth} deep (${rel})`,
        );
    },
  };
}

interface ResolvedEntry {
  /** `/`-separated, from the skill folder. */
  rel: string;
  real: string;
  dir: boolean;
  mode: number;
}

/** Every real folder under `root`, links not followed, within the budget. */
function ownFolders(
  root: string,
  budget: ReturnType<typeof skillBudget>,
  excluded: (path: string) => boolean,
): Set<string> {
  const own = new Set<string>([root]);
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || excluded(join(dir, entry.name))) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      budget.depth(childRel);
      own.add(join(dir, entry.name));
      walk(join(dir, entry.name), childRel);
    }
  };
  walk(root, "");
  return own;
}

/**
 * The tree of the skill folder `dir` as an agent's copy holds it: the folder and every link in it
 * are followed to what they resolve to. Copied, a relative link would point at nothing, and a link
 * into the source would no longer lead into it. A link that leaves `within` (when given), leads to
 * nothing, or leads to a folder that holds it is left out and named in `dropped`. So is a link to a
 * folder the copy holds already, at its own place in the skill or through an earlier link: each
 * folder is copied once, so links that fan out cannot multiply it. Throws SkillTooLargeError past
 * `SKILL_LIMITS`.
 */
function resolvedTree(
  places: Places,
  dir: string,
  within: string | undefined,
  dropped: DroppedLink[],
) {
  const bound = within === undefined ? undefined : realpathSync(within);
  const entries: ResolvedEntry[] = [];
  const budget = skillBudget();
  const root = realpathSync(dir);
  const excluded = mergeWorkspaces(places, root);
  // Only needed to detect symlinks pointing to folders already owned by this tree.
  let reached: Set<string> | undefined;
  const walk = (real: string, rel: string, open: readonly string[]) => {
    for (const dirent of readdirSync(real, { withFileTypes: true })) {
      const name = dirent.name;
      const path = join(real, name);
      const childRel = rel ? `${rel}/${name}` : name;
      budget.depth(childRel);
      let target = path;
      const linked = dirent.isSymbolicLink();
      let isDir = dirent.isDirectory();
      let isFile = dirent.isFile();
      let stat: Stats | undefined;
      if (linked) {
        try {
          target = realpathSync(path);
          stat = statSync(target);
        } catch {
          dropped.push({ path: childRel, reason: "nothing" });
          continue;
        }
        if (bound !== undefined && !inside(bound, target)) {
          dropped.push({ path: childRel, reason: "outside" });
          continue;
        }
        isDir = stat.isDirectory();
        isFile = stat.isFile();
      } else if (!isDir && !isFile) {
        stat = lstatSync(path);
        isDir = stat.isDirectory();
        isFile = stat.isFile();
      }
      if (isDir) {
        if (excluded(target)) continue;
        if (open.some((folder) => inside(target, folder))) {
          dropped.push({ path: childRel, reason: "loop" });
          continue;
        }
        if (linked) {
          reached ??= ownFolders(root, skillBudget(), excluded);
          if (reached.has(target)) {
            dropped.push({ path: childRel, reason: "again" });
            continue;
          }
          reached.add(target);
        }
        entries.push({ rel: childRel, real: target, dir: true, mode: 0 });
        walk(target, childRel, [...open, target]);
      } else if (isFile) {
        stat ??= lstatSync(target);
        budget.file(stat.size);
        entries.push({ rel: childRel, real: target, dir: false, mode: stat.mode });
      }
    }
  };
  walk(root, "", [root]);
  return entries;
}

/** Single-pass `resolvedHashes` + `resolvedExecutables` for a skill source tree. */
export function resolvedSnapshot(places: Places, dir: string, within?: string): TreeSnapshot {
  const hashes = dict<string>();
  const execs: string[] = [];
  if (!existsSync(dir)) return { hashes, executables: execs };
  const checkExec = process.platform !== "win32";
  for (const entry of resolvedTree(places, dir, within, [])) {
    if (entry.dir) continue;
    hashes[entry.rel] = sha256(readFileSync(entry.real));
    if (checkExec && (entry.mode & 0o111) !== 0) execs.push(entry.rel);
  }
  return { hashes: sorted(hashes), executables: execs.sort() };
}

/**
 * Hashes of the copy `copyResolved(dir, within)` makes, without making it: what `hashDir` of a
 * fresh copy reads.
 */
export function resolvedHashes(places: Places, dir: string, within?: string): Hashes {
  const hashes = dict<string>();
  if (!existsSync(dir)) return hashes;
  for (const entry of resolvedTree(places, dir, within, []))
    if (!entry.dir) hashes[entry.rel] = sha256(readFileSync(entry.real));
  return sorted(hashes);
}

const ownHash = (hashes: Hashes, file: string) =>
  Object.hasOwn(hashes, file) ? hashes[file] : undefined;

/** Files whose hash differs between two trees, including added and removed ones. */
export function changedFiles(before: Hashes, after: Hashes): string[] {
  const files = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...files].filter((file) => ownHash(before, file) !== ownHash(after, file)).sort();
}

export function sameTree(a: Hashes, b: Hashes): boolean {
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (ownHash(a, key) !== ownHash(b, key)) return false;
  }
  return true;
}

/** Files copied by this process, for tests that count them. */
let copied = 0;
export const countCopies = (files: number) => {
  copied += files;
};
export const copiedFiles = () => copied;

/**
 * Copies a file or folder tree; a link is copied as a link with the same target. Not cpSync: on
 * Windows, Node 22's cpSync fails for a path with non-ASCII characters, such as a HOME named José.
 * A file system that can clone a file (Btrfs, XFS, APFS) shares its blocks until either side is
 * written.
 */
function copyTree(
  places: Places,
  from: string,
  to: string,
  excluded = mergeWorkspaces(places, from),
) {
  const stat = lstatSync(from);
  if (stat.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
  else if (stat.isDirectory()) {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const path = join(from, entry.name);
      if (entry.isDirectory() && excluded(path)) continue;
      copyTree(places, path, join(to, entry.name), excluded);
    }
  } else {
    copyFileSync(from, to, constants.COPYFILE_FICLONE);
    copied++;
  }
}

/**
 * Copies `from`, a folder of a cache that another process may be changing, to the new folder `to`:
 * the entries whose name is `wanted`, at any depth. Returns false, with nothing at `to`, when it
 * can't, so the caller downloads instead. It copies and never links, as git sets the times of an
 * object it is given again, and the original would get them too.
 */
export async function copyCached(
  from: string,
  to: string,
  wanted: (name: string) => boolean = () => true,
): Promise<boolean> {
  const copy = async (source: string, dest: string) => {
    const entries = await readdir(source, { withFileTypes: true });
    await mkdir(dest, { recursive: true });
    for (const entry of entries.filter(({ name }) => wanted(name))) {
      const paths = [join(source, entry.name), join(dest, entry.name)] as const;
      if (entry.isDirectory()) await copy(...paths);
      else await copyFile(...paths, constants.COPYFILE_FICLONE);
    }
  };
  try {
    await copy(from, to);
    return true;
  } catch {
    // Not there, or gone or replaced meanwhile.
    rmSync(to, { recursive: true, force: true });
    return false;
  }
}

/** Replaces `to` with a copy of `from`. */
export function copyDir(places: Places, from: string, to: string) {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(dirname(to), { recursive: true });
  copyTree(places, from, to);
}

/**
 * Replaces `to` with a copy of the skill folder `from` that holds no links: each is copied as what
 * it resolves to (see `resolvedTree`). Returns the links it left out.
 */
export function copyResolved(
  places: Places,
  from: string,
  to: string,
  within?: string,
): DroppedLink[] {
  const dropped: DroppedLink[] = [];
  const entries = resolvedTree(places, from, within, dropped);
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  for (const entry of entries) {
    const path = join(to, entry.rel);
    if (entry.dir) mkdirSync(path, { recursive: true });
    else {
      copyFileSync(entry.real, path, constants.COPYFILE_FICLONE);
      copied++;
    }
  }
  return dropped;
}

const REPLACING = /^\.(.+)\.(\d+)\.(new|old)$/;

/** The folders beside `to` that a replacement builds the new tree in and moves the old one to. */
const replacingPaths = (to: string) => {
  const stem = join(dirname(to), `.${basename(to)}.${process.pid}`);
  return { temp: `${stem}.new`, old: `${stem}.old` };
};

/**
 * Replaces the folder `to` with `from`, copied or, with `move`, renamed. The new tree is made
 * beside `to` and renamed into place, so a crash leaves the old tree or the new one, never half of
 * one; `recoverReplaced` cleans up after it.
 */
export function replaceDir(places: Places, from: string, to: string, { move = false } = {}) {
  mkdirSync(dirname(to), { recursive: true });
  const { temp, old } = replacingPaths(to);
  rmSync(temp, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
  if (move) moveDir(places, from, temp);
  else copyTree(places, from, temp);
  const replaced = lstat(to) !== undefined;
  if (replaced) renameSync(to, old);
  renameSync(temp, to);
  if (replaced) rmSync(old, { recursive: true, force: true });
}

/**
 * Replaces the folder `to` with a copy of `from` only while `to` still hashes to `expected`, and
 * returns the files that differ when it does not, changing nothing. An edit saved after the caller
 * last looked is caught: the copy is checked, renamed aside in one step, and checked again before
 * the new tree takes its place.
 */
export function replaceUnchanged(
  places: Places,
  from: string,
  to: string,
  expected: Hashes,
): string[] {
  const { temp, old } = replacingPaths(to);
  rmSync(temp, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
  copyTree(places, from, temp);
  let edited = changedFiles(expected, hashDir(places, to));
  if (edited.length === 0) {
    renameSync(to, old);
    edited = changedFiles(expected, hashDir(places, old));
    if (edited.length > 0) renameSync(old, to);
    else renameSync(temp, to);
  }
  rmSync(temp, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
  return edited;
}

/**
 * Deletes the folder `dir` only while it still hashes to `expected`, and returns the files that
 * differ when it does not, keeping it. As in `replaceUnchanged`, an edit saved after the caller
 * last looked is caught: the folder is checked, renamed aside in one step, and checked again.
 */
export function removeUnchanged(places: Places, dir: string, expected: Hashes): string[] {
  if (lstat(dir) === undefined) return [];
  let edited = changedFiles(expected, hashDir(places, dir));
  if (edited.length > 0) return edited;
  const { old } = replacingPaths(dir);
  rmSync(old, { recursive: true, force: true });
  renameSync(dir, old);
  edited = changedFiles(expected, hashDir(places, old));
  if (edited.length > 0) renameSync(old, dir);
  else rmSync(old, { recursive: true, force: true });
  return edited;
}

/**
 * Finishes what a killed `replaceDir` or `renameFolder` left in `dir`: a new tree that was never
 * renamed into place is deleted, and an old tree whose replacement never arrived, or a folder left
 * under its third name, goes back. Only for a folder that one process at a time writes, such as
 * the store under the sync lock: every `replaceDir` tree in it is a killed process's, even when its
 * pid now belongs to a running one.
 */
export function recoverReplaced(dir: string) {
  if (!existsSync(dir)) return;
  recoverRenames(dir);
  for (const name of readdirSync(dir)) {
    const match = REPLACING.exec(name);
    const original = match?.[1];
    if (original === undefined) continue;
    const path = join(dir, name);
    const target = join(dir, original);
    if (match?.[3] === "old" && lstat(target) === undefined) renameSync(path, target);
    else rmSync(path, { recursive: true, force: true });
  }
}

/** Whether another process with this pid runs; this process counts as not running. */
export function isRunning(pid: number): boolean {
  if (!(pid > 0) || pid === process.pid) return false;
  // Windows pids are multiples of 4, and it ignores the low two bits: 4242 would ask about 4240.
  if (process.platform === "win32" && pid % 4 !== 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrno(error, "EPERM");
  }
}

/** Moves a directory, copying when it crosses file systems. */
export function moveDir(places: Places, from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch (error) {
    if (!isErrno(error, "EXDEV")) throw error;
    copyTree(places, from, to);
    rmSync(from, { recursive: true, force: true });
  }
}

const RENAMING = /^(.+)\.(\d+)\.rename$/;

/**
 * Renames `from` to `to`, names that may differ only in case or Unicode form: macOS and Windows
 * see one entry there, so it goes through a third name, which `recoverRenames` puts back after a
 * kill. Returns false, changing nothing, when `from` is missing or `to` is another entry.
 */
export function renameFolder(from: string, to: string): boolean {
  if (from === to) return true;
  if (!lstat(from)) return false;
  const temp = `${from}.${process.pid}.rename`;
  renameSync(from, temp);
  if (lstat(to)) {
    renameSync(temp, from);
    return false;
  }
  renameSync(temp, to);
  return true;
}

/**
 * Puts each entry a killed `renameFolder` left in `dir` under its third name back under the name it
 * had, where nothing took that name. With `names`, only entries that had one of them.
 */
export function recoverRenames(dir: string, names?: ReadonlySet<string>) {
  for (const name of readdirSync(dir)) {
    const match = RENAMING.exec(name);
    const original = match?.[1];
    if (original === undefined || isRunning(Number(match?.[2])) || (names && !names.has(original)))
      continue;
    const restored = join(dir, original);
    if (lstat(restored) === undefined) renameSync(join(dir, name), restored);
  }
}

export function isErrno(error: unknown, ...codes: string[]): boolean {
  // doctor-disable-next-line typescript/boundaries/no-cross-realm-builtin-instanceof -- errors come from node:fs in the same realm
  return error instanceof Error && "code" in error && codes.includes(String(error.code));
}

/** A JSON file that exists but does not parse: cut short by a crash or a full disk, or hand-edited. */
export class JsonFileError extends Error {}

/** Some Windows editors start a UTF-8 file with a byte order mark, which JSON.parse refuses. */
export const withoutBom = (text: string) => text.replace(/^\uFEFF/, "");

/** Every JSON object as a `dict`, so the names it is keyed by never reach Object.prototype. */
const parse = (text: string): unknown =>
  JSON.parse(text, (_key, value: unknown) =>
    isRecord(value) ? dict(Object.entries(value)) : value,
  );

/** Parses a JSON file, skipping a byte order mark. */
export const readJsonFile = (path: string): unknown =>
  parse(withoutBom(readFileSync(path, "utf8")));

export function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  const text = withoutBom(readFileSync(path, "utf8"));
  try {
    return parse(text);
  } catch (error) {
    throw new JsonFileError(`${path} is not valid JSON: ${errorMessage(error)}`);
  }
}

/** `readJson` for records the program rebuilds anyway (last run, fleet cache, sessions): a corrupt one reads as missing. */
export function readJsonOrNothing(path: string): unknown {
  try {
    return readJson(path);
  } catch (error) {
    if (error instanceof JsonFileError) return undefined;
    throw error;
  }
}

let owner: string | undefined;

/**
 * Where this process's pid means something, for the names of its temporary files: the host name,
 * and on Linux the pid namespace too. Machines and containers that share one HOME repeat pids, so
 * a temp file whose pid is not running here may be another one's write in progress.
 */
export function tempOwner(): string {
  if (owner !== undefined) return owner;
  let ns = "";
  if (process.platform === "linux")
    try {
      ns = `-ns${readlinkSync("/proc/self/ns/pid").replace(/\D/g, "")}`;
    } catch {
      // No pid namespace to read (an old kernel, a restricted container): the host name alone names the owner.
    }
  owner = `${
    hostname()
      .replace(/[^A-Za-z0-9-]/g, "-")
      .slice(0, 64) || "host"
  }${ns}`;
  return owner;
}

/**
 * The temporary file `writeJson` writes `path` through.
 * @internal Exported for the tests, which name a stale write's file as `writeJson` would.
 */
export function jsonTemp(path: string, pid = process.pid): string {
  return `${path}.${tempOwner()}.${pid}.${crypto().randomBytes(6).toString("hex")}.tmp`;
}

/** Who wrote a temporary file named by `jsonTemp`, or undefined for any other name. */
export function jsonTempWriter(name: string): { owner: string; pid: number } | undefined {
  const match = /\.json\.([A-Za-z0-9-]+)\.(\d+)\.[0-9a-f]{12}\.tmp$/.exec(name);
  const owner = match?.[1];
  return owner === undefined ? undefined : { owner, pid: Number(match?.[2]) };
}

/** Writes JSON through a temporary file, so a crash never leaves half a file. */
export function writeJson(path: string, value: unknown) {
  writeJsonAndGetText(path, value);
}

/** State checkpoints compare the exact text written with the next read. */
export function writeJsonAndGetText(path: string, value: unknown): string {
  mkdirSync(dirname(path), { recursive: true });
  // Who wrote it, for sweeping after a kill, and a random part, since pids repeat.
  const temp = jsonTemp(path);
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(temp, text);
  renameSync(temp, path);
  return text;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A list of strings, as a JSON file may hold one. */
export const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * Where JSON.parse stopped in a file, as " at line L column C", without the snippet of the text
 * its message can quote, since the file may hold a secret.
 */
export function jsonErrorAt(error: unknown): string {
  const at = /\(line (\d+) column (\d+)\)/.exec(errorMessage(error));
  return at ? ` at line ${at[1]} column ${at[2]}` : "";
}
