import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isNativeError } from "node:util/types";
import { git, GitError, gitOut } from "fleethosts/exec";
import type { Places } from "fleethosts/places";
import {
  errorMessage,
  changedFiles,
  collisions,
  dict,
  gitUrl,
  hashDir,
  isCommitRef,
  nameKey,
  refusals,
} from "../../io/index.ts";
import { SKIP_DIRS } from "../files.ts";
import type { CloneSource, Source } from "../plan.ts";
import type { SourceState } from "../state.ts";
import {
  type SourceResult,
  type SourceContext,
  result,
  neverFetched,
  discoverInPlace,
} from "./discover.ts";
import { windowsNames, fetchGitSource } from "./git.ts";
import { filesAt } from "./apply.ts";

// Working clones and local folders: linked in place.

function parsePorcelain(output: string): string[] {
  const files: string[] = [];
  const entries = output.split("\0").values();
  for (const entry of entries) {
    if (entry.length < 4) continue;
    files.push(entry.slice(3));
    // Renames and copies are followed by their original path.
    if (entry[0] === "R" || entry[0] === "C") files.push(entries.next().value ?? "");
  }
  return files.filter(Boolean);
}

export async function syncClone(
  source: CloneSource,
  state: SourceState,
  ctx: SourceContext,
): Promise<SourceResult> {
  const out = result(source, "unchanged");
  const dir = source.path;
  const ahead = await ctx.cloneAhead?.(source);
  if (!existsSync(join(dir, ".git"))) {
    if (ctx.offline) {
      out.status = "offline";
      neverFetched(out, ctx, `${dir} is not cloned yet`);
      if (existsSync(dir))
        out.skills = await discoverInPlace(ctx.places, source, dir, out.warnings);
      return out;
    }
    if (ctx.dryRun) {
      out.status = "installed";
      if (lstatSync(dir, { throwIfNoEntry: false })) {
        out.previewLimitation = `${source.id}: ${dir} exists and is not a git repository`;
        out.skills = await discoverInPlace(ctx.places, source, dir, out.warnings);
      } else {
        out.warnings.push(`${source.id}: ${dir} is not cloned yet; sync clones it`);
        // What the clone will hold, read from the repository through the (dry run's) git cache,
        // so a plan counts the skills the clone brings.
        try {
          const upstream = await (ctx.fetchGit?.(source) ??
            fetchGitSource(ctx.places, source, ctx.cacheDir));
          out.skills = await discoverInPlace(ctx.places, source, upstream.dir, out.warnings);
          out.to = upstream.commit;
        } catch (error) {
          out.warnings.push(
            `${source.id}: cannot read ${gitUrl(source.git)}: ${errorMessage(error)}`,
          );
        }
      }
      return out;
    }
    try {
      if (lstatSync(dir, { throwIfNoEntry: false }))
        throw new Error(`${dir} exists and is not a git repository`);
      if (ahead?.error) throw ahead.error;
      (ahead?.temp ?? (await cloneBeside(ctx.places, source))).install();
      await nameClashes(ctx.places, source, dir, out.warnings, true);
      out.status = "installed";
      out.to = await gitOut(["rev-parse", "HEAD"], dir);
      out.changed = await gitFiles(["ls-files", "-z"], dir);
    } catch (error) {
      out.status = "error";
      out.error = errorMessage(error);
      return out;
    }
  } else {
    try {
      const before = await gitOut(["rev-parse", "HEAD"], dir);
      out.from = before;
      out.to = before;
      if (!state.commit) out.changed = await gitFiles(["ls-files", "-z"], dir);
      const clashes = await nameClashes(ctx.places, source, dir, out.warnings, !ctx.dryRun);
      if (ctx.offline) out.status = "offline";
      else await updateClone(source, dir, before, ctx, out, clashes, ahead?.fetched);
    } catch (error) {
      // The clone is still on disk (git may be missing or broken): keep linking what it has.
      out.status = "error";
      out.error = errorMessage(error);
      out.changed = [];
      out.skills = await discoverInPlace(ctx.places, source, dir, out.warnings);
      return out;
    }
  }
  state.commit = out.to;
  state.fetchedAt = ctx.now;
  out.skills = await discoverInPlace(ctx.places, source, dir, out.warnings);
  return out;
}

/** Keep a first clone private until its turn, even when another sync uses the same parent. */
export async function cloneBeside(places: Places, source: CloneSource, runGit = git) {
  const dir = source.path;
  mkdirSync(dirname(dir), { recursive: true });
  const scratch = mkdtempSync(join(dirname(dir), `.${places.program}-clone-`));
  const temp = join(scratch, basename(dir));
  let owned = true;
  function dispose() {
    if (!owned) return;
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    owned = false;
  }
  function failed(error: unknown): never {
    dispose();
    if (isNativeError(error)) error.message = error.message.replaceAll(temp, () => dir);
    throw error;
  }
  try {
    await cloneAt(source, temp, runGit);
  } catch (error) {
    failed(error);
  }
  return {
    dispose,
    install() {
      try {
        renameSync(temp, dir);
      } catch (error) {
        failed(error);
      }
      dispose();
    },
  };
}

/** Clones a working clone at its `ref`: a branch or tag, or else a commit, checked out detached. */
export async function cloneAt(source: Pick<CloneSource, "git" | "ref">, dir: string, runGit = git) {
  const url = gitUrl(source.git);
  const clone = (ref?: string) =>
    runGit(["clone", "--quiet", ...(ref ? ["--branch", ref] : []), "--", url, dir], {
      timeoutMs: 600_000,
      allowFail: true,
      keepTerminal: true,
    });
  const ref = source.ref;
  let cloned = await clone(ref);
  if (cloned.code === 0 || !ref || !isCommitRef(ref)) {
    if (cloned.code !== 0)
      throw new GitError(["clone", ...(ref ? ["--branch", ref] : []), "--", url, dir], cloned);
    return;
  }
  cloned = await clone();
  if (cloned.code !== 0) throw new GitError(["clone", "--", url, dir], cloned);
  try {
    const commit = await findCommit(dir, ref, runGit, true);
    if (!commit) throw new Error(`${url} has no branch, tag or commit ${ref}`);
    await runGit(["checkout", "--quiet", "--detach", commit], { cwd: dir });
  } catch (error) {
    // Nobody worked in a clone made a moment ago, and left on the default branch it would follow it.
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Checks what live sync can actually link before init removes a personal copy. */
export async function confirmCloneSkills(
  places: Places,
  source: CloneSource,
  scratch: string,
  previewCommit: string | undefined,
): Promise<Set<string>> {
  if (!previewCommit) return new Set();
  const existing = existsSync(join(source.path, ".git"));
  const probe = join(scratch, "checkout");
  if (!existing || source.ref) {
    const hooks = join(scratch, "empty-hooks");
    mkdirSync(hooks);
    await cloneAt(source, probe, (args, options) =>
      git(["-c", `core.hooksPath=${hooks}`, ...args], options),
    );
    if ((await gitOut(["rev-parse", "HEAD"], probe)) !== previewCommit) return new Set();
  }
  if (existing && source.ref) {
    const checkout = async (dir: string) => {
      const commit = await gitOut(["rev-parse", "HEAD"], dir);
      const head = await git(["symbolic-ref", "--quiet", "HEAD"], { cwd: dir, allowFail: true });
      if (head.code === 1) return [commit];
      if (head.code !== 0) throw new Error(`cannot read the checked-out branch in ${dir}`);
      const [remote, ref] = (
        await gitOut(
          [
            "for-each-ref",
            "--format=%(upstream:remotename)%00%(upstream:remoteref)",
            head.stdout.trim(),
          ],
          dir,
        )
      ).split("\0");
      if (!remote || !ref) throw new Error(`the checked-out branch in ${dir} has no upstream`);
      return [commit, ref, await gitOut(["remote", "get-url", "--", remote], dir)];
    };
    const expected = await checkout(probe);
    const actual = await checkout(source.path);
    if (expected.length !== actual.length || expected.some((part, index) => part !== actual[index]))
      return new Set();
  }
  const skills = await discoverInPlace(places, source, existing ? source.path : probe, []);
  return new Set(skills.map((skill) => skill.name));
}

/** The commit a ref names in a clone, fetching it from origin when the clone does not have it. */
async function findCommit(
  dir: string,
  ref: string,
  runGit = git,
  firstClone = false,
): Promise<string | undefined> {
  const resolve = async () => {
    const found = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      cwd: dir,
      allowFail: true,
    });
    return found.code === 0 ? found.stdout.trim() : undefined;
  };
  const known = await resolve();
  if (known) return known;
  // A commit on no branch is fetched by its full id; a shorter one can only be looked up locally.
  if (ref.length !== 40) return undefined;
  const fetched = await runGit(["fetch", "--quiet", "--", "origin", ref], {
    cwd: dir,
    // Existing clones can still try a full fetch. First clones need the failure for retry.
    allowFail: !firstClone,
    timeoutMs: 300_000,
    keepTerminal: true,
  });
  return fetched.code === 0 ? resolve() : undefined;
}

/**
 * A working clone pinned to a commit stays on it: nothing is fast-forwarded. When the manifest
 * names another commit, the clone moves to it unless local edits touch files that differ.
 */
async function updatePinned(
  source: CloneSource,
  ref: string,
  dir: string,
  before: string,
  ctx: SourceContext,
  out: SourceResult,
  clashes: Clashes,
) {
  if (before.startsWith(ref.toLowerCase())) return;
  if (ctx.dryRun) {
    out.warnings.push(`${source.id}: ${dir} is at ${before.slice(0, 7)}; sync checks out ${ref}`);
    if (source.update !== "review" || ctx.apply)
      out.previewLimitation = `${source.id}: checking out ${ref} in the working clone may change destinations not reflected in the preview`;
    return;
  }
  let commit = await findCommit(dir, ref);
  if (!commit) {
    await git(["fetch", "--quiet", "--", "origin"], {
      cwd: dir,
      timeoutMs: 300_000,
      keepTerminal: true,
    });
    commit = await findCommit(dir, ref);
  }
  if (!commit) {
    out.status = "error";
    out.error = `${gitUrl(source.git)} has no branch, tag or commit ${ref}`;
    return;
  }
  await moveClone(source, dir, before, commit, MOVES.pinned, ctx, out, clashes);
}

/** How a working clone moves: a pinned one checks its commit out, a branch fast-forwards. */
const MOVES = {
  pinned: {
    git: ["checkout", "--quiet", "--detach"],
    edited: "local edits touch files that differ at the pinned commit",
    failed: "git checkout failed",
  },
  upstream: {
    git: ["merge", "--ff-only", "--quiet"],
    edited: "local edits touch files that changed upstream",
    failed: "git merge --ff-only failed",
  },
} as const;

/**
 * Moves a working clone from HEAD to `commit`. A source under review only lists the incoming
 * files, and local edits to any of them hold the clone where it is.
 */
async function moveClone(
  source: CloneSource,
  dir: string,
  before: string,
  commit: string,
  move: (typeof MOVES)[keyof typeof MOVES],
  ctx: SourceContext,
  out: SourceResult,
  clashes: Clashes,
) {
  // A rename also removes the old path, which may have local edits or match a hook.
  const changes = (to: string) =>
    gitFiles(["diff", "--no-renames", "--name-only", "-z", before, to, "--"], dir);
  const incoming = await changes(commit);
  if (source.update === "review" && !ctx.apply) {
    out.status = "review";
    out.pending = [{ skill: "*", reason: "review", files: incoming }];
    return;
  }
  const dirty = await localEdits(dir, clashes);
  const overlap = incoming.filter((file) => dirty.has(file));
  if (overlap.length > 0) {
    out.status = "held";
    out.held = { reason: move.edited, files: overlap };
    return;
  }
  let moved = await git([...move.git, commit], { cwd: dir, allowFail: true });
  // git refuses to overwrite a file it sees as changed, and it sees a name clash that way.
  if (moved.code !== 0 && incoming.some((file) => clashes.has(file)))
    moved = await moveAroundClashes(dir, commit, incoming, clashes);
  if (moved.code !== 0) {
    out.status = "held";
    out.held = { reason: moved.stderr.trim() || move.failed, files: [] };
    return;
  }
  out.status = "updated";
  out.to = move === MOVES.upstream ? await gitOut(["rev-parse", "HEAD"], dir) : commit;
  if (out.to === before) return;
  const changed = out.to === commit ? incoming : await changes(out.to);
  out.changed = [...new Set([...out.changed, ...changed])];
}

async function gitFiles(args: string[], dir: string): Promise<string[]> {
  return (await git(args, { cwd: dir })).stdout.split("\0").filter(Boolean);
}

async function fetchAllUsesOnlyUpstream(dir: string, remote: string): Promise<boolean> {
  const remotes = await git(["remote"], { cwd: dir, allowFail: true });
  if (remotes.code !== 0 || remotes.stdout.trim() !== remote) return false;
  const skip = await git(
    ["config", "--type=bool", "--get-regexp", "^remote\\..*\\.(skipdefaultupdate|skipfetchall)$"],
    { cwd: dir, allowFail: true },
  );
  if (skip.code !== 0) return skip.code === 1 && !skip.stderr.trim();
  const effective = skip.stdout
    .trim()
    .split(/\r?\n/)
    .findLast(
      (line) =>
        line.startsWith(`remote.${remote}.skipdefaultupdate `) ||
        line.startsWith(`remote.${remote}.skipfetchall `),
    );
  return effective === undefined || effective.endsWith(" false");
}

/** What a dry run says of a working clone's update, which it never fetches. */
async function previewClone(
  source: CloneSource,
  dir: string,
  before: string,
  tracking: string,
  ctx: SourceContext,
  out: SourceResult,
) {
  const checkedOut = await gitOut(["symbolic-ref", "HEAD"], dir);
  const [remote, remoteRef, trackingRef] = (
    await gitOut(
      [
        "for-each-ref",
        "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)",
        checkedOut,
      ],
      dir,
    )
  ).split("\0");
  const remoteHead =
    remote && remoteRef
      ? await git(["ls-remote", "--refs", "--", remote, remoteRef], {
          cwd: dir,
          allowFail: true,
          timeoutMs: 30_000,
          keepTerminal: true,
        })
      : undefined;
  const advertised =
    remoteHead?.code === 0
      ? remoteHead.stdout
          .split(/\r?\n/)
          .map((line) => line.split("\t"))
          .find(([, ref]) => ref === remoteRef)?.[0]
      : undefined;
  if (advertised === before && remote && remoteRef?.startsWith("refs/heads/")) {
    const prefix = `refs/remotes/${remote}/`;
    const branch = remoteRef.slice("refs/heads/".length);
    const fetch = await git(["config", "--get-all", `remote.${remote}.fetch`], {
      cwd: dir,
      allowFail: true,
    });
    if (fetch.code === 0 && trackingRef === `${prefix}${branch}`) {
      const refspec = fetch.stdout.trim();
      const mapping = refspec.replace(/^\+/, "");
      if (mapping === `refs/heads/*:${prefix}*` || mapping === `${remoteRef}:${trackingRef}`) {
        const fetchAll = await git(
          ["config", "--type=bool", "--default=false", "--get", "fetch.all"],
          { cwd: dir, allowFail: true },
        );
        if (
          fetchAll.code === 0 &&
          (fetchAll.stdout.trim() === "false" ||
            (fetchAll.stdout.trim() === "true" && (await fetchAllUsesOnlyUpstream(dir, remote)))) &&
          (refspec.startsWith("+") || (await gitOut(["rev-parse", "@{u}"], dir)) === before)
        )
          return;
      }
    }
  }
  const note = advertised
    ? `${source.id}: ${tracking} may update the working clone; the preview uses its current checkout`
    : `${source.id}: cannot verify the upstream of the working clone ${dir}`;
  out.warnings.push(note);
  if (source.update !== "review" || ctx.apply) out.previewLimitation = note;
}

/** The branch the checked-out one follows; a non-zero exit when there is none. */
export const upstreamOf = (dir: string, runGit = git) =>
  runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], {
    cwd: dir,
    allowFail: true,
  });

export const fetchUpstream = (dir: string, runGit = git) =>
  runGit(["fetch", "--quiet"], {
    cwd: dir,
    allowFail: true,
    timeoutMs: 300_000,
    keepTerminal: true,
  });

async function updateClone(
  source: CloneSource,
  dir: string,
  before: string,
  ctx: SourceContext,
  out: SourceResult,
  clashes: Clashes,
  fetchedAhead: Awaited<ReturnType<typeof git>> | undefined,
) {
  if (source.ref && isCommitRef(source.ref)) {
    const branch = await git(["symbolic-ref", "--quiet", "HEAD"], { cwd: dir, allowFail: true });
    if (branch.code !== 0) return updatePinned(source, source.ref, dir, before, ctx, out, clashes);
  }
  const upstream = await upstreamOf(dir);
  if (upstream.code !== 0) {
    out.warnings.push(`${source.id}: the checked-out branch has no upstream, so it is not updated`);
    return;
  }
  const tracking = upstream.stdout.trim();
  if (ctx.dryRun) return previewClone(source, dir, before, tracking, ctx, out);
  const fetched = fetchedAhead ?? (await fetchUpstream(dir));
  if (fetched.code !== 0) {
    out.status = "error";
    out.error = `git fetch failed: ${fetched.stderr.trim()}`;
    return;
  }
  const [ahead, behind] = (
    await gitOut(["rev-list", "--left-right", "--count", "HEAD...@{u}"], dir)
  )
    .split(/\s+/)
    .map(Number);
  if (ahead) {
    const lost = await rewrittenAway(dir, tracking);
    if (lost > 0) {
      out.status = "held";
      out.held = {
        reason: `${tracking} was force-pushed and no longer has ${lost} commit${lost === 1 ? "" : "s"} checked out here; it stays at ${before.slice(0, 7)} until you reset or push it`,
        files: [],
      };
      return;
    }
  }
  if (!behind) return;
  if (ahead) {
    out.status = "held";
    out.held = {
      reason: `${ahead} local commit${ahead === 1 ? "" : "s"} not on ${tracking}`,
      files: [],
    };
    return;
  }
  await moveClone(
    source,
    dir,
    before,
    await gitOut(["rev-parse", "@{u}"], dir),
    MOVES.upstream,
    ctx,
    out,
    clashes,
  );
}

/** A `/`-separated path as macOS and Windows compare it. */
export const foldedPath = (path: string) => path.split("/").map(nameKey).join("/");

/** Files with uncommitted changes in a working clone, untracked ones too, but not `clashes`. */
async function localEdits(dir: string, clashes: Clashes): Promise<Set<string>> {
  const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: dir,
  });
  return new Set(parsePorcelain(status.stdout).filter((file) => !clashes.has(file)));
}

/** Tracked files that share one file on macOS and Windows, each mapped to the one kept there. */
type Clashes = ReadonlyMap<string, string>;

/**
 * Warns for the paths of a working clone that Windows can't write (`windowsNames`), as for a git
 * source. Returns the files whose paths differ only in case or Unicode form (skills/Foo/SKILL.md
 * and skills/foo/SKILL.md), when what is on disk is one of their committed versions. macOS and
 * Windows check such paths out into one file, so git sees all but one of them as changed; that is
 * not a local edit, and must not hold the rest of the clone back. Warns once for each clash. With
 * `write`, the shared file is made to hold the path first in byte order, the one the git cache and
 * every other system link.
 */
async function nameClashes(
  places: Places,
  source: CloneSource,
  dir: string,
  warnings: string[],
  write: boolean,
): Promise<Clashes> {
  const entries = (await gitOut(["ls-files", "--stage", "-z"], dir))
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta = "", path = ""] = line.split("\t");
      return { blob: meta.split(" ")[1], path };
    });
  windowsNames(source, refusals(entries.map((entry) => entry.path)), warnings);
  const found = collisions(entries.map((entry) => entry.path));
  for (const { path, kept } of found)
    warnings.push(
      `${source.id}: ${kept} and ${path} differ only in case or Unicode form, so macOS and Windows check them out as one folder; ${places.program} uses ${kept} there, and git's view of the other is not a local edit. Rename one of them upstream`,
    );
  const clashes = new Map<string, string>();
  if (found.length === 0) return clashes;
  const groups = Map.groupBy(entries, (entry) => foldedPath(entry.path));
  for (const group of groups.values()) {
    group.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    const [first, second] = group;
    if (!first || !second) continue;
    const blobs = new Set(group.map((entry) => entry.blob));
    let explained = true;
    let keptOnDisk = true;
    for (const entry of group) {
      const file = join(dir, entry.path);
      const onDisk = lstatSync(file, { throwIfNoEntry: false })?.isFile()
        ? await gitOut(["hash-object", "--", entry.path], dir)
        : undefined;
      if (onDisk === undefined || !blobs.has(onDisk)) explained = false;
      if (entry === first && onDisk !== entry.blob) keptOnDisk = false;
    }
    if (!explained) continue;
    for (const entry of group) clashes.set(entry.path, first.path);
    if (write && !keptOnDisk)
      await git(["checkout-index", "--force", "-z", "--stdin"], {
        cwd: dir,
        input: `${first.path}\0`,
      });
  }
  return clashes;
}

/**
 * Moves a working clone to `commit` and writes the `incoming` files, when some of them clash by
 * name: git's own merge and checkout refuse, since they see the clash as a local edit. The caller
 * checked that no other local edit touches an incoming file. The kept path of each clash is
 * written last, so on macOS and Windows the file they share holds it.
 */
async function moveAroundClashes(
  dir: string,
  commit: string,
  incoming: readonly string[],
  clashes: Clashes,
) {
  const reset = await git(["reset", "--quiet", "--mixed", commit], { cwd: dir, allowFail: true });
  if (reset.code !== 0) return reset;
  const tracked = new Set(await gitFiles(["ls-files", "-z"], dir));
  const trackedKeys = new Set([...tracked].map(foldedPath));
  for (const file of incoming)
    // A removed path that shares its file with a tracked one on this disk stays.
    if (!trackedKeys.has(foldedPath(file))) {
      rmSync(join(dir, file), { force: true });
      // Like git, leave no folder a removal emptied.
      for (let parent = dirname(file); parent !== "."; parent = dirname(parent))
        try {
          rmdirSync(join(dir, parent));
        } catch {
          break;
        }
    }
  const kept = new Set(incoming.flatMap((file) => clashes.get(file) ?? []));
  const write = [
    ...incoming.filter((file) => tracked.has(file) && !kept.has(file)),
    ...[...kept].filter((file) => tracked.has(file)),
  ];
  return git(["checkout-index", "--force", "-z", "--stdin"], {
    cwd: dir,
    allowFail: true,
    input: write.map((file) => `${file}\0`).join(""),
  });
}

/** Local commits that `tracking` once had and lost: upstream rewrote its history under them. */
async function rewrittenAway(dir: string, tracking: string): Promise<number> {
  const reflog = await git(["reflog", "show", "--format=%H", "-n", "50", tracking, "--"], {
    cwd: dir,
    allowFail: true,
  });
  const previous = reflog.stdout.split("\n").filter(Boolean);
  if (reflog.code !== 0 || previous.length === 0) return 0;
  const local = new Set((await gitOut(["rev-list", "HEAD", "--not", "@{u}"], dir)).split("\n"));
  const dropped = (await gitOut(["rev-list", ...previous, "--not", "@{u}"], dir)).split("\n");
  return dropped.filter((commit) => commit && local.has(commit)).length;
}

export async function syncLocal(
  source: Extract<Source, { kind: "local" }>,
  state: SourceState,
  ctx: SourceContext,
) {
  const out = result(source, "unchanged");
  if (!existsSync(source.local)) {
    out.status = "error";
    out.error = `${source.local} does not exist`;
    return out;
  }
  out.skills = await discoverInPlace(ctx.places, source, source.local, out.warnings);
  // A folder has no commits to compare, so each skill's files are hashed, as the store's are, and
  // the changes go to hooks as paths inside the folder. Installed dependencies and git's own files
  // are no edit of a skill, and can be thousands of files.
  const hashed = out.skills.map((skill) => ({
    skill,
    hashes: hashDir(ctx.places, skill.dir, undefined, SKIP_DIRS),
  }));
  const now = new Set(out.skills.map((skill) => skill.name));
  const at = (name: string, path: string | undefined) => filesAt(source, { name, path });
  for (const [name, record] of Object.entries(state.skills))
    if (!now.has(name))
      out.changed.push(
        ...Object.keys(record.hashes).map((file) => `${at(name, record.path)}${file}`),
      );
  for (const { skill, hashes } of hashed) {
    const files = changedFiles(state.skills[skill.name]?.hashes ?? {}, hashes);
    out.changed.push(...files.map((file) => `${at(skill.name, skill.path)}${file}`));
  }
  if (!state.fetchedAt) out.status = "installed";
  else if (out.changed.length > 0) out.status = "updated";
  state.skills = dict(
    hashed.map(({ skill, hashes }) => [
      skill.name,
      { hashes, ...(skill.path === undefined ? {} : { path: skill.path }) },
    ]),
  );
  state.fetchedAt = ctx.now;
  return out;
}
