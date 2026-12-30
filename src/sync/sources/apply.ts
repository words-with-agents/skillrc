import { copyFileSync, existsSync, lstatSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Places } from "fleethosts/places";
import {
  changedFiles,
  changedModes,
  copyExecuteBits,
  executables,
  hashDir,
  type Hashes,
  inside,
  isRecord,
  nameKey,
  readJsonOrNothing,
  removeUnchanged,
  renameFolder,
  replaceDir,
  replaceUnchanged,
  sameTree,
  writeJson,
} from "../../io/index.ts";
import type { Source, VendoredSource } from "../plan.ts";
import type { IndexArchive, InstalledCopy, SourceState } from "../state.ts";
import { type SourceResult, type SourceContext, type Found, select } from "./discover.ts";
import { storePaths, publicationPaths, treeKey } from "./store.ts";

// Applying a vendored source's staged skills to the store.

/**
 * Looks for local edits of the copies in a store, and what each waiting update changes. A copy
 * published by a sync killed before it saved state.json is an update, not an edit.
 */
export function lookForEdits(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
) {
  for (const [name, copy] of Object.entries(state.skills)) {
    const { live, base } = storePaths(ctx.storeDir, name);
    const publishing = join(ctx.storeDir, "publishing", name);
    if (!existsSync(live)) continue;
    const now = hashDir(ctx.places, live);
    const files = changedFiles(copy.hashes, now);
    const published = existsSync(publishing) && sameTree(hashDir(ctx.places, publishing), now);
    if (existsSync(publishing) && !ctx.dryRun) {
      if (published) replaceDir(ctx.places, publishing, base);
      rmSync(publishing, { recursive: true, force: true });
    }
    const receipts = publicationPaths(ctx.storeDir, name);
    if (files.length === 0) {
      if (!ctx.dryRun) rmSync(receipts, { recursive: true, force: true });
      continue;
    }
    // If the witness was already retired, the matching base still proves publication until the
    // source checkpoint saves the new hashes together with its change notifications.
    if (published || (existsSync(base) && sameTree(hashDir(ctx.places, base), now))) {
      const pathsByTree = readJsonOrNothing(join(receipts, "paths.json"));
      const receipt = isRecord(pathsByTree) ? pathsByTree[treeKey(now)] : undefined;
      const path = isRecord(receipt) ? receipt.path : receipt;
      copy.path = typeof path === "string" ? path : path === null ? undefined : copy.path;
      if (source.kind === "git")
        copy.commit =
          typeof path === "string" && isRecord(receipt) && typeof receipt.commit === "string"
            ? receipt.commit
            : null;
      if (source.kind === "npm") {
        copy.version =
          isRecord(receipt) && typeof receipt.version === "string" ? receipt.version : undefined;
        copy.npmPackageKey =
          isRecord(receipt) && typeof receipt.npmPackageKey === "string"
            ? receipt.npmPackageKey
            : undefined;
      }
      reportVendoredUpdate(source, out, { name, path: copy.path }, files);
      copy.hashes = now;
      // The record is of the archive before this copy.
      delete copy.archive;
      continue;
    }
    out.edited.push({ skill: name, files });
  }
  for (const [skill, pending] of Object.entries(state.pending)) {
    const { base, upstream } = storePaths(ctx.storeDir, skill);
    out.pending.push({
      skill,
      reason: pending.reason,
      files: existsSync(upstream)
        ? includeModeChanges(
            ctx.places,
            changedFiles(state.skills[skill]?.hashes ?? {}, hashDir(ctx.places, upstream)),
            base,
            upstream,
          )
        : [],
    });
  }
}

/**
 * A skill the index still lists that did not come through, because its download stalled or failed
 * or `skills` refused its archive, is no deletion: its last good copy stays, in `heldBack`, and a
 * failed download is an error naming it. Without a readable index, every
 * skill that did not come through stays.
 */
export function heldBackFromIndex(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  {
    listed,
    staged,
    settled,
    mismatched,
    refused,
    skipped,
    installFailures,
    heldBack,
  }: {
    listed: { name: string; at: string }[] | undefined;
    staged: ReadonlyMap<string, string>;
    settled: ReadonlySet<string>;
    mismatched: ReadonlyMap<string, string>;
    refused: readonly string[];
    skipped: ReadonlyMap<string, string>;
    installFailures: ReadonlyMap<string, string>;
    heldBack: Set<string>;
  },
) {
  const keep = (name: string) => {
    const kept =
      state.skills[name] !== undefined && existsSync(storePaths(ctx.storeDir, name).live);
    if (kept || Object.hasOwn(state.pending, name)) heldBack.add(name);
    return kept ? "it keeps its last good copy" : "it is not installed";
  };
  if (!listed) {
    const lost = Object.keys(state.skills).filter(
      (name) => !staged.has(name) && !mismatched.has(name),
    );
    for (const name of lost) keep(name);
    if (lost.length > 0)
      out.warnings.push(
        `${source.id}: could not confirm whether the index still lists ${lost.join(", ")}, so they keep their last good copies`,
      );
    return;
  }
  const errors: string[] = [];
  for (const { name, at } of listed) {
    if (
      staged.has(name) ||
      settled.has(name) ||
      mismatched.has(name) ||
      select(source, [{ name }], []).length === 0
    )
      continue;
    const refusal = refused.find((why) => why.startsWith(at));
    const failure = installFailures.get(name);
    const tooLarge = skipped.get(name);
    if (tooLarge !== undefined)
      out.warnings.push(`${source.id}: skipped the skill "${name}": ${tooLarge}, so ${keep(name)}`);
    else if (refusal) errors.push(`"${name}" did not download (${refusal}), so ${keep(name)}`);
    else if (failure) errors.push(`"${name}" did not install (${failure}), so ${keep(name)}`);
    else
      out.warnings.push(
        `${source.id}: rejected "${name}": its archive is invalid or unsafe, so ${keep(name)}`,
      );
  }
  if (errors.length > 0) out.error = [out.error, ...errors].filter(Boolean).join("; ");
}

/**
 * Stores a SKILL.md that is a link as the file it points to, since Codex and Cursor skip a skill
 * whose SKILL.md is a link. `skills` copies a link that stays in the skill's folder as its file and
 * drops one that leaves it, leaving a skill without SKILL.md. A link to a file elsewhere in the
 * source is copied here; a skill whose SKILL.md leaves the source is dropped, with a warning.
 */
export function linkedSkillMds(
  source: VendoredSource,
  root: string,
  chosen: readonly Found[],
  staged: Map<string, string>,
  warnings: string[],
) {
  const realRoot = realpathSync(root);
  for (const skill of chosen) {
    const dir = staged.get(skill.name);
    if (!dir || skill.path === undefined) continue;
    const file = join(root, skill.path, "SKILL.md");
    if (!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    let real: string | undefined;
    try {
      real = realpathSync(file);
    } catch {
      // A link to nothing leaves `real` unset, and the warning below says so.
    }
    if (real && inside(realRoot, real) && statSync(real).isFile()) {
      rmSync(join(dir, "SKILL.md"), { force: true });
      copyFileSync(real, join(dir, "SKILL.md"));
    } else {
      staged.delete(skill.name);
      warnings.push(
        `${source.id}: skipped the skill "${skill.name}": its SKILL.md links to ${real ? "a file outside the source" : "nothing"}`,
      );
    }
  }
}

/**
 * A skill whose name changed upstream only in case or Unicode form (alpha to Alpha) is the same
 * skill: its install record, a pending update, local edits and its store folders move to the new
 * name. macOS and Windows keep both names in one folder, so it is renamed through a third name.
 */
export function carryRenames(
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  chosen: readonly Found[],
  staged: ReadonlyMap<string, string>,
  settled: ReadonlySet<string>,
) {
  const upstream = chosen.filter((skill) => staged.has(skill.name) || settled.has(skill.name));
  if (upstream.every((skill) => state.skills[skill.name])) return;
  const now = new Set(upstream.map((skill) => skill.name));
  const previous = new Map<string, [string, InstalledCopy]>();
  for (const entry of Object.entries(state.skills)) {
    const [name] = entry;
    if (now.has(name)) continue;
    const key = nameKey(name);
    if (!previous.has(key)) previous.set(key, entry);
  }
  if (!previous.size) return;
  const renamed = new Map<string, string>();
  for (const skill of upstream) {
    if (state.skills[skill.name]) continue;
    const prior = previous.get(nameKey(skill.name));
    if (prior === undefined) continue;
    const [old, record] = prior;
    if (!ctx.dryRun) {
      const from = storePaths(ctx.storeDir, old);
      const to = storePaths(ctx.storeDir, skill.name);
      for (const kind of ["live", "base", "upstream"] as const)
        if (!renameFolder(from[kind], to[kind]) && existsSync(from[kind])) {
          // A folder under the new name with no record of its own is left over: the record wins.
          rmSync(to[kind], { recursive: true, force: true });
          renameFolder(from[kind], to[kind]);
        }
    }
    state.skills[skill.name] = record;
    delete state.skills[old];
    if (state.pending[old]) {
      state.pending[skill.name] = state.pending[old];
      delete state.pending[old];
    }
    renamed.set(old, skill.name);
  }
  if (renamed.size)
    for (const entry of [...out.edited, ...out.pending])
      entry.skill = renamed.get(entry.skill) ?? entry.skill;
}

/** The folder of a skill's files in what `changed` lists. */
export const filesAt = (source: Source, skill: Found) =>
  source.kind === "index" || skill.path === undefined
    ? `${skill.name}/`
    : skill.path === "."
      ? ""
      : `${skill.path}/`;

function reportVendoredUpdate(source: Source, out: SourceResult, skill: Found, files: string[]) {
  if (!out.updated.includes(skill.name)) out.updated.push(skill.name);
  out.changed.push(...files.map((file) => `${filesAt(source, skill)}${file}`));
}

const includeModeChanges = (places: Places, files: string[], base: string, incoming: string) =>
  [
    ...new Set([
      ...files,
      ...changedModes(executables(places, base), executables(places, incoming)),
    ]),
  ].sort();

/** What an apply of a vendored source's update decides on the way, and the mode it runs in. */
interface ApplyRun {
  write: boolean;
  /** Updates wait for approval instead of being applied. */
  review: boolean;
  commit: string | undefined;
  /** The npm package version being applied. */
  version: string | undefined;
  npmPackageKey: string | undefined;
  /** The index archive a staged skill came from. */
  archiveOf: (name: string) => IndexArchive | undefined;
  /** Skills with local edits, with the files. */
  edited: Map<string, string[]>;
  /** Updates held back, by skill. */
  pending: Map<string, SourceResult["pending"][number]>;
}

const installedRecord = (
  source: VendoredSource,
  run: ApplyRun,
  hashes: Hashes,
  { name, path }: Found,
) => {
  const archive = run.archiveOf(name);
  return {
    hashes,
    path,
    ...(archive ? { archive } : {}),
    ...(source.kind === "git" ? { commit: run.commit ?? null } : {}),
    ...(run.version ? { version: run.version, npmPackageKey: run.npmPackageKey } : {}),
  };
};

function holdVendored(
  state: SourceState,
  ctx: SourceContext,
  run: ApplyRun,
  name: string,
  from: string | undefined,
  reason: "review" | "edited",
  files: string[],
  path?: string,
) {
  const paths = storePaths(ctx.storeDir, name);
  const incoming = from ? hashDir(ctx.places, from) : {};
  const hasUpstream = existsSync(paths.upstream);
  const upstreamChanged = from
    ? !hasUpstream ||
      includeModeChanges(
        ctx.places,
        changedFiles(hashDir(ctx.places, paths.upstream), incoming),
        paths.upstream,
        from,
      ).length > 0
    : hasUpstream;
  if (run.write && upstreamChanged) {
    if (from) replaceDir(ctx.places, from, paths.upstream);
    else rmSync(paths.upstream, { recursive: true, force: true });
  }
  const since = upstreamChanged ? ctx.now : (state.pending[name]?.since ?? ctx.now);
  if (run.write)
    state.pending[name] = {
      reason,
      since,
      ...(from && run.commit ? { path, commit: run.commit, tree: treeKey(incoming) } : {}),
      ...(from && run.version
        ? { version: run.version, npmPackageKey: run.npmPackageKey, tree: treeKey(incoming) }
        : {}),
    };
  run.pending.set(name, { skill: name, reason, files });
}

// The base first: a kill between the two leaves a copy that matches its record or the update.
function installFromStage(ctx: SourceContext, from: string, paths: ReturnType<typeof storePaths>) {
  replaceDir(ctx.places, from, paths.base);
  replaceDir(ctx.places, from, paths.live, { move: true });
}

function applyVendoredSkill(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  run: ApplyRun,
  skill: Found,
  from: string,
  {
    rebuilt,
    firstRun,
    earlier,
  }: {
    rebuilt: readonly string[];
    firstRun: boolean;
    earlier: ReadonlyMap<string, Hashes>;
  },
) {
  const paths = storePaths(ctx.storeDir, skill.name);
  const incoming = hashDir(ctx.places, from);
  const record = state.skills[skill.name];
  if (!record && existsSync(paths.live)) {
    // A copy without an install record (state.json was lost): upstream becomes its base, and a
    // copy that differs from it counts as edited, so it is never overwritten.
    const seen = earlier.get(skill.name);
    // An earlier upstream copy is updated like any other, unless an edit came since.
    const files =
      seen && (!run.write || replaceUnchanged(ctx.places, from, paths.live, seen).length === 0)
        ? []
        : changedFiles(incoming, hashDir(ctx.places, paths.live));
    if (run.write) {
      replaceDir(ctx.places, from, paths.base);
      state.skills[skill.name] = installedRecord(source, run, incoming, skill);
    }
    out.skills.push({ name: skill.name, dir: paths.live, path: skill.path });
    // New to the records (a killed sync may have copied it), so hooks hear about it again.
    out.added.push(skill.name);
    out.changed.push(...Object.keys(incoming).map((file) => `${filesAt(source, skill)}${file}`));
    if (files.length > 0) {
      out.edited.push({ skill: skill.name, files });
      out.warnings.push(
        `${source.id}: ${skill.name} has no install record and differs from upstream, so it is kept as a local edit; see \`${ctx.places.program} diff ${skill.name}\``,
      );
    }
    return;
  }
  if ((!record || !existsSync(paths.live)) && run.review && !firstRun) {
    holdVendored(state, ctx, run, skill.name, from, "review", Object.keys(incoming), skill.path);
    return;
  }
  out.skills.push({ name: skill.name, dir: paths.live, path: skill.path });
  if (!record || !existsSync(paths.live)) {
    if (run.write) {
      installFromStage(ctx, from, paths);
      state.skills[skill.name] = installedRecord(source, run, incoming, skill);
    }
    out.added.push(skill.name);
    out.changed.push(...Object.keys(incoming).map((file) => `${filesAt(source, skill)}${file}`));
    return;
  }
  const contents = changedFiles(record.hashes, incoming);
  const files = existsSync(paths.base)
    ? includeModeChanges(ctx.places, contents, paths.base, from)
    : contents;
  if (contents.length === 0) {
    if (files.length > 0) {
      if (run.review) {
        holdVendored(state, ctx, run, skill.name, from, "review", files, skill.path);
        return;
      }
      if (run.write) {
        for (const file of files) copyExecuteBits(from, paths.live, file);
        for (const file of files) copyExecuteBits(from, paths.base, file);
      }
      reportVendoredUpdate(source, out, skill, files);
    }
    if (run.write) rmSync(paths.upstream, { recursive: true, force: true });
    delete state.pending[skill.name];
    if (run.write) state.skills[skill.name] = installedRecord(source, run, incoming, skill);
    if (rebuilt.includes(skill.name)) {
      // New to the records (a killed sync may have copied it), so hooks hear about it again.
      out.added.push(skill.name);
      out.changed.push(...Object.keys(incoming).map((file) => `${filesAt(source, skill)}${file}`));
    }
    return;
  }
  if (run.edited.has(skill.name) && sameTree(hashDir(ctx.places, paths.live), incoming)) {
    // The copy is already this update: a sync killed after it replaced the copy and before it
    // saved state.json. It is no edit; the record and the base catch up.
    if (run.write) {
      replaceDir(ctx.places, from, paths.base);
      rmSync(paths.upstream, { recursive: true, force: true });
      state.skills[skill.name] = installedRecord(source, run, incoming, skill);
      delete state.pending[skill.name];
    }
    run.edited.delete(skill.name);
    out.edited = out.edited.filter((entry) => entry.skill !== skill.name);
    reportVendoredUpdate(source, out, skill, files);
    return;
  }
  const editedFiles = run.edited.get(skill.name);
  if (run.review || editedFiles) {
    holdVendored(
      state,
      ctx,
      run,
      skill.name,
      from,
      editedFiles ? "edited" : "review",
      files,
      skill.path,
    );
    return;
  }
  if (run.write) {
    // Edits were looked for before the fetch; one saved since then is caught here.
    const publishing = join(ctx.storeDir, "publishing", skill.name);
    writeJson(join(publicationPaths(ctx.storeDir, skill.name), "paths.json"), {
      [treeKey(record.hashes)]: {
        path: record.path ?? null,
        commit: record.commit === undefined ? state.commit : record.commit,
        version: record.version,
        npmPackageKey: record.npmPackageKey,
      },
      [treeKey(incoming)]: {
        path: skill.path ?? null,
        commit: run.commit,
        version: run.version,
        npmPackageKey: run.npmPackageKey,
      },
    });
    replaceDir(ctx.places, from, publishing);
    const late = replaceUnchanged(ctx.places, publishing, paths.live, record.hashes);
    if (late.length > 0) {
      rmSync(publishing, { recursive: true, force: true });
      run.edited.set(skill.name, late);
      out.edited.push({ skill: skill.name, files: late });
      holdVendored(state, ctx, run, skill.name, from, "edited", files, skill.path);
      return;
    }
    replaceDir(ctx.places, publishing, paths.base);
    rmSync(publishing, { recursive: true, force: true });
    rmSync(paths.upstream, { recursive: true, force: true });
    state.skills[skill.name] = installedRecord(source, run, incoming, skill);
    delete state.pending[skill.name];
  }
  reportVendoredUpdate(source, out, skill, files);
}

function dropVendoredSkill(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  run: ApplyRun,
  name: string,
  record: InstalledCopy,
  heldBack: ReadonlySet<string>,
  reviewRemovals: ReadonlySet<string> | undefined,
) {
  const paths = storePaths(ctx.storeDir, name);
  if (heldBack.has(name)) {
    out.skills.push({ name, dir: paths.live, path: record.path });
    return;
  }
  if (run.edited.has(name) || (run.review && (reviewRemovals?.has(name) ?? true))) {
    if (run.edited.has(name))
      out.warnings.push(`${source.id}: ${name} is gone upstream but has local edits, so it stays`);
    else holdVendored(state, ctx, run, name, undefined, "review", Object.keys(record.hashes));
    out.skills.push({
      name,
      dir: paths.live,
      path: record.path,
      retainedRemoval: true,
    });
    return;
  }
  if (run.write) {
    // Edits were looked for before the fetch; one saved since then keeps the skill.
    const late = removeUnchanged(ctx.places, paths.live, record.hashes);
    if (late.length > 0) {
      out.edited.push({ skill: name, files: late });
      out.warnings.push(`${source.id}: ${name} is gone upstream but has local edits, so it stays`);
      out.skills.push({
        name,
        dir: paths.live,
        path: record.path,
        retainedRemoval: true,
      });
      return;
    }
    for (const dir of Object.values(paths)) rmSync(dir, { recursive: true, force: true });
    rmSync(publicationPaths(ctx.storeDir, name), { recursive: true, force: true });
    delete state.skills[name];
    delete state.pending[name];
  }
  out.removed.push(name);
}

export function applyVendored(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  chosen: Found[],
  staged: Map<string, string>,
  {
    rebuilt,
    firstRun,
    earlier,
    commit,
    version,
    npmPackageKey,
    archiveOf = () => undefined,
    heldBack = new Set(),
    settled = new Set(),
    reviewRemovals,
  }: {
    /** Skills whose install record was rebuilt from the store this run. */
    rebuilt: readonly string[];
    firstRun: boolean;
    /**
     * Skills without an install record whose copy is an earlier upstream version, unedited, and
     * the copy's hashes then.
     */
    earlier: ReadonlyMap<string, Hashes>;
    commit?: string;
    version?: string;
    npmPackageKey?: string;
    archiveOf?: ApplyRun["archiveOf"];
    /** Skills upstream still has but whose download was refused: their copy stays as it is. */
    heldBack?: ReadonlySet<string>;
    /** Skills that were not staged because their copy is from this revision already. */
    settled?: ReadonlySet<string>;
    reviewRemovals?: ReadonlySet<string>;
  },
) {
  const run: ApplyRun = {
    write: !ctx.dryRun,
    review: source.update === "review" && !ctx.apply,
    commit,
    version,
    npmPackageKey,
    archiveOf,
    edited: new Map(out.edited.map((entry) => [entry.skill, entry.files])),
    pending: new Map(),
  };
  for (const skill of chosen) {
    const from = staged.get(skill.name);
    if (from)
      applyVendoredSkill(source, state, ctx, out, run, skill, from, { rebuilt, firstRun, earlier });
    else if (settled.has(skill.name))
      out.skills.push({
        name: skill.name,
        dir: storePaths(ctx.storeDir, skill.name).live,
        path: skill.path,
      });
  }
  for (const entry of out.pending)
    if (heldBack.has(entry.skill) && !run.pending.has(entry.skill))
      run.pending.set(entry.skill, entry);
  const kept = new Set([...staged.keys(), ...settled]);
  for (const [name, record] of Object.entries(state.skills))
    if (!kept.has(name))
      dropVendoredSkill(source, state, ctx, out, run, name, record, heldBack, reviewRemovals);
  out.pending = [...run.pending.values()].sort((a, b) => (a.skill < b.skill ? -1 : 1));
  if (run.write)
    for (const name of Object.keys(state.pending))
      if (!run.pending.has(name)) {
        delete state.pending[name];
        rmSync(storePaths(ctx.storeDir, name).upstream, { recursive: true, force: true });
      }
  if (firstRun && out.added.length > 0) out.status = "installed";
  else if (out.updated.length > 0 || out.added.length > 0 || out.removed.length > 0)
    out.status = "updated";
  else if (out.pending.some((entry) => entry.reason === "review")) out.status = "review";
}
