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
import { basename, dirname, join, relative, sep } from "node:path";
import { type Places, placePaths } from "fleethosts/places";
import {
  errorMessage,
  hashDir,
  inside,
  isErrno,
  isMergeScratch,
  lstat,
  mergeRecoveryPointer,
  mergeWorkspaceReceipt,
  readMergeRecoveryPointer,
  registerMergeWorkspace,
  sha256,
  UserError,
} from "../../io/index.ts";

/** A file in one tree of a merge: its bytes, or the target of a link, which merge never follows. */
export type Content = Buffer | { link: string };

export const sameContent = (a: Content | undefined, b: Content | undefined) => {
  if (a === undefined || b === undefined) return a === b;
  if (Buffer.isBuffer(a) || Buffer.isBuffer(b))
    return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b);
  return a.link === b.link;
};

/** The first of `file`'s folders under `dir` that is a link, `/`-separated, or undefined. */
export function linkedFolder(dir: string, file: string): string | undefined {
  const parts = file.split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const folder = parts.slice(0, i).join("/");
    if (lstat(join(dir, folder))?.isSymbolicLink()) return folder;
  }
  return undefined;
}

/** Whether git takes `data` for binary: a NUL byte in its first 8000 bytes. */
export const binary = (data: Buffer) => data.subarray(0, 8000).includes(0);

/** `file` in the tree `dir`, read without following a link; one inside a linked folder reads as that link. */
export function readContent(dir: string, file: string): Content | undefined {
  const folder = linkedFolder(dir, file);
  if (folder !== undefined) return { link: readlinkSync(join(dir, folder)) };
  const path = join(dir, file);
  const stat = lstat(path);
  if (stat?.isSymbolicLink()) return { link: readlinkSync(path) };
  return stat?.isFile() ? readFileSync(path) : undefined;
}

export function writeMergeFile(path: string, content: Buffer, bits: number, flag: "w" | "wx") {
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
export function writeSidecar(
  target: string,
  content: Buffer,
  suffix = ".upstream",
  bits = 0,
): string {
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
export type Snapshot = ReturnType<typeof mergeSnapshot>;

export function mergeSnapshot(places: Places, dir: string | undefined) {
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
  // doctor-disable-next-line typescript/boundaries/no-unvalidated-deserialization -- the file is the scratch record this program wrote just before retiring a merge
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
      // doctor-disable-next-line typescript/boundaries/no-unvalidated-deserialization -- the file is the publish marker this program wrote, and both fields are optional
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
export function recoverMergeUnit(places: Places, live: string, dryRun: boolean) {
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
export function replaceMergeUnit(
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
