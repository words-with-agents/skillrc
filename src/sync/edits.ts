import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { git, GitError } from "fleethosts/exec";
import { type Places, placePaths } from "fleethosts/places";
import { copyDir, hashDir, listFiles, lstat, moveDir, UserError, tildify } from "../io/index.ts";
import { itemPath } from "./files.ts";
import {
  type Fork,
  type ForkChange,
  type InPlaceSource,
  isVendored,
  ITEM_KINDS,
  type Plan,
  type PlanEdit,
  type Source,
} from "./plan.ts";
import { pendingGitBase, pendingNpmRevision, storePaths } from "./sources.ts";
import { loadState, saveState, type State } from "./state.ts";
import { checkForks, forkBase, forkLines, forkUpstream, gitFork } from "./edits/forks.ts";
import {
  confine,
  kept,
  linkedDir,
  locate,
  personalSkillsDir,
  personalSource,
  type Located,
} from "./edits/locate.ts";
import { type MergeResult, conflictLines, mergeTrees, unresolvedFiles } from "./edits/merge.ts";
import { activeMergeRecovery, recoverMergeUnit } from "./edits/recovery.ts";

export {
  activeMergeRecovery,
  checkForks,
  conflictLines,
  confine,
  forkLines,
  type MergeResult,
  personalSkillsDir,
  personalSource,
  unresolvedFiles,
};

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

/** The two copies of skill `name` that a patch compares. */
interface Pair {
  name: string;
  from: Side;
  to: Side;
}

/**
 * The patch between the two copies of every skill in `pairs`, from one git process. They are copied
 * into a scratch folder first, so the headers read `local/<name>/SKILL.md` rather than store paths.
 */
async function diffPairs(
  places: Places,
  pairs: readonly Pair[],
  [from, to]: [from: string, to: string],
): Promise<string> {
  const scratch = mkdtempSync(join(tmpdir(), `${places.program}-diff-`));
  try {
    for (const pair of pairs)
      for (const side of [pair.from, pair.to]) {
        const copy = join(scratch, side.label, pair.name);
        // The scratch volume can fold case even when the store distinguishes the names.
        if (pairs.length > 1 && existsSync(copy)) throw new Error("overlapping skill folders");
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
      from,
      to,
    ];
    const result = await git(args, { cwd: scratch, allowFail: true });
    if (result.code !== 0 && result.code !== 1) throw new GitError(args, result);
    // A read error can share the exit code for differences and leave a partial patch.
    if (pairs.length > 1 && result.code === 1 && (!result.stdout || result.stderr))
      throw new GitError(args, result);
    return result.stdout;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The patch from one copy of skill `name` to another. */
const diffDirs = (places: Places, name: string, from: Side, to: Side): Promise<string> =>
  diffPairs(places, [{ name, from, to }], [`${from.label}/${name}`, `${to.label}/${name}`]);

/** Most bytes copied for one git process, which bounds its patch, its run time and the scratch folder. */
const BATCH_BYTES = 16 * 1024 * 1024;

/**
 * The size of both copies when they hold the same paths, else undefined. git pairs the files that
 * only one side has as renames, across skills too, so a skill with such a file needs its own process.
 */
function sharedSize(places: Places, { from, to }: Pair): number | undefined {
  // git follows a linked folder it is given, not one it finds inside.
  if (!lstat(from.dir)?.isDirectory() || !lstat(to.dir)?.isDirectory()) return undefined;
  const files = listFiles(places, from.dir).sort();
  const others = listFiles(places, to.dir).sort();
  if (files.length !== others.length || files.some((file, i) => file !== others[i]))
    return undefined;
  let size = 0;
  for (const dir of [from.dir, to.dir])
    for (const file of files) size += lstat(join(dir, file))?.size ?? 0;
  return size;
}

/**
 * Whether git's configuration makes a patch depend on the other files in the same process: an order
 * file sorts across skills, and an external diff program is told how many files there are.
 */
async function patchesDependOnEachOther(): Promise<boolean> {
  if (process.env.GIT_EXTERNAL_DIFF) return true;
  const settings = String.raw`^diff\.(.*\.)?(command|external|orderfile)$`;
  const found = await git(["config", "--name-only", "--get-regexp", settings], {
    cwd: tmpdir(),
    allowFail: true,
  });
  return found.code !== 1;
}

/** `pairs` in the same order, those that can share a git process grouped. */
function batches(places: Places, pairs: readonly Pair[]): Pair[][] {
  const out: Pair[][] = [];
  let open: { pairs: Pair[]; size: number } | undefined;
  for (const pair of pairs) {
    const size = sharedSize(places, pair);
    const last = open?.pairs.at(-1);
    if (
      size !== undefined &&
      open &&
      last &&
      open.size + size <= BATCH_BYTES &&
      // git walks a folder in byte order, which is not JavaScript's for every name.
      Buffer.compare(Buffer.from(last.name), Buffer.from(pair.name)) < 0
    ) {
      open.pairs.push(pair);
      open.size += size;
      continue;
    }
    const next = [pair];
    out.push(next);
    open = size === undefined ? undefined : { pairs: next, size };
  }
  return out;
}

/** The patches of `pairs`, the same bytes as one `diffDirs` after another. */
async function diffHeld(places: Places, pairs: readonly Pair[]): Promise<string> {
  const one = ({ name, from, to }: Pair) => diffDirs(places, name, from, to);
  if (pairs.length > 1 && !(await patchesDependOnEachOther())) {
    try {
      const parts: string[] = [];
      for (const batch of batches(places, pairs)) {
        const [first] = batch;
        parts.push(
          first && batch.length === 1
            ? await one(first)
            : await diffPairs(places, batch, ["local", "upstream"]),
        );
      }
      return parts.join("");
    } catch {
      // One at a time below, so the error names the skill that failed.
    }
  }
  const parts: string[] = [];
  for (const pair of pairs) parts.push(await one(pair));
  return parts.join("");
}

/** A pending update against the copy in use. */
const heldPair = ({ store, label }: Pick<ReturnType<typeof kept>, "store" | "label">): Pair => ({
  name: label,
  from: { dir: store.live, label: "local" },
  to: { dir: store.upstream, label: "upstream" },
});

/** A vendored skill's or file's pending update against the copy in use, or else its local edits. */
function diffVendored(
  places: Places,
  state: State,
  source: Source,
  located: Pick<Located, "name" | "item">,
): Promise<string> {
  const { records, key, store, label } = kept(places, state, source, located);
  if (Object.hasOwn(records.pending, key)) {
    const { name, from, to } = heldPair({ store, label });
    return diffDirs(places, name, from, to);
  }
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
      const held = Object.keys(state.sources[source.id]?.pending ?? {}).sort();
      parts.push(
        await diffHeld(
          places,
          held.map((name) => heldPair(kept(places, state, source, { name }))),
        ),
      );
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
    const base = await forkBase(places, fork.fork);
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
    archive: undefined,
    ...(source.kind === "git" ? { path: pending?.path, commit: pending?.commit ?? null } : {}),
    ...(source.kind === "npm" ? pendingNpmRevision(records.pending[key], hashes) : {}),
  };
  rmSync(store.upstream, { recursive: true, force: true });
  delete records.pending[key];
  saveState(places, state);
  return record(result, store.live);
}

/** What `fork` did, or would do in a dry run. */
export interface Forked {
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
