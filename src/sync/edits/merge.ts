import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, sep } from "node:path";
import { git } from "fleethosts/exec";
import { type Places } from "fleethosts/places";
import { changedModes, copyExecuteBits, lstat, UserError, tildify } from "../../io/index.ts";
import { type State } from "../state.ts";
import {
  linkedFolder,
  readContent,
  sameContent,
  binary,
  writeMergeFile,
  writeSidecar,
  mergeSnapshot,
  recoverMergeUnit,
  replaceMergeUnit,
  type Content,
  type Snapshot,
} from "./recovery.ts";

export interface MergeResult {
  merged: string[];
  conflicts: string[];
  /** For each conflict git's markers can't show, the file merge wrote beside it, relative to the copy. */
  markers?: Record<string, string>;
  /** The conflicts an earlier merge left were resolved, and this merge recorded that. */
  resolved?: boolean;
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
export async function mergeTrees(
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
    const marker =
      conflict.markers && Object.hasOwn(conflict.markers, file)
        ? conflict.markers[file]
        : undefined;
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
