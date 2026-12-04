import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
  changedFiles,
  dict,
  type Hashes,
  segmentProblem,
  sha256,
  SKILL_LIMITS,
} from "../../io/index.ts";
import {
  dropEmptyKind,
  type FileLister,
  type FileTarget,
  findFileItems,
  itemId,
  itemName,
  itemPath,
  pathsLister,
  targetPath,
  treeLister,
} from "../files.ts";
import {
  type InPlaceSource,
  isFileKind,
  ITEM_KINDS,
  type ItemKind,
  type Source,
  type VendoredSource,
} from "../plan.ts";
import type { FileItems, SourceState } from "../state.ts";
import { type SourceResult, type SourceContext, result, type Found } from "./discover.ts";
import { keptSkills, recoverStore, rebuildRecords } from "./store.ts";
import { lookForEdits, applyVendored } from "./apply.ts";

// Files besides skills: instruction files, subagents and commands, and the MCP and hook
// definition files (see files.ts).

/** The kinds of files a source gives now or gave before, whose items sync looks at. */
const fileKindsOf = (source: Source, state: SourceState): ItemKind[] =>
  ITEM_KINDS.filter((kind) => source.files?.[kind] !== undefined || state.files?.[kind]);

/** A definition file's text, or undefined when it can't be read. */
function definitionText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * A kind's records shaped as a source's, so the store code for skills keeps its items: an item is
 * a folder of one file, named by `itemName`. The view shares its records with `state`.
 */
function itemsView(state: SourceState, kind: ItemKind) {
  const files = (state.files ??= {});
  const records = (files[kind] ??= { items: dict(), pending: dict() });
  return { view: { ...state, skills: records.items, pending: records.pending }, records };
}

/** Forgets a kind with nothing recorded, and its store folder. */
function dropKindIfEmpty(state: SourceState, kind: ItemKind, dir: string, write: boolean) {
  const items = state.files?.[kind];
  if (items && (Object.keys(items.items).length > 0 || Object.keys(items.pending).length > 0))
    return;
  if (state.files) delete state.files[kind];
  if (state.files && Object.keys(state.files).length === 0) delete state.files;
  if (write && existsSync(dir)) dropEmptyKind(dir);
}

/**
 * Takes what the store code reported for a kind's items into the source's result, named by item
 * id (`<kind>/<path>`), as `diff`, `merge` and the report name them.
 */
function mergeItems(out: SourceResult, sub: SourceResult, kind: ItemKind, names: string[]) {
  const id = (name: string) => itemId(kind, itemPath(name));
  const known = [...new Set(names)].sort((a, b) => b.length - a.length);
  const escaped = known.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = known.length > 0 ? new RegExp(escaped.join("|"), "g") : undefined;
  out.added.push(...sub.added.map(id));
  out.updated.push(...sub.updated.map(id));
  out.removed.push(...sub.removed.map(id));
  out.changed.push(...sub.changed);
  out.edited.push(...sub.edited.map((entry) => ({ ...entry, skill: id(entry.skill) })));
  out.pending.push(...sub.pending.map((entry) => ({ ...entry, skill: id(entry.skill) })));
  out.warnings.push(
    ...sub.warnings.map((warning) =>
      pattern ? warning.replace(pattern, (name) => id(name)) : warning,
    ),
  );
  if (sub.added.length + sub.updated.length + sub.removed.length > 0) {
    if (out.status === "unchanged" || out.status === "review") out.status = "updated";
  } else if (sub.pending.some((entry) => entry.reason === "review") && out.status === "unchanged")
    out.status = "review";
}

/**
 * Where a review-mode source's items were approved to go: the agents recorded at the last sync
 * that fetched it, or before one recorded them, a file's links. A definition is never linked, so
 * without a record this is undefined and the store's copies count as approved.
 */
function approvedTargets(
  source: VendoredSource,
  kind: ItemKind,
  { selected, instructionGlobs }: FileItems,
  ctx: SourceContext,
): Map<string, FileTarget[]> | undefined {
  const approved = new Map<string, FileTarget[]>();
  if (selected) {
    for (const [name, agents] of Object.entries(selected)) {
      const path = itemPath(name);
      const targets = findFileItems(source, kind, pathsLister([path]), []).get(path) ?? [];
      const retained = targets.filter(
        ({ agent }) =>
          agents.includes(agent) &&
          (kind !== "instructions" ||
            instructionGlobs?.[agent] === source.files?.instructions?.[agent]),
      );
      if (retained.length > 0) approved.set(path, retained);
    }
    return approved;
  }
  if (!isFileKind(kind)) return undefined;
  if (kind === "instructions") return approved;
  for (const [destination, link] of Object.entries(ctx.fileLinks ?? {})) {
    if (link.source !== source.id || link.kind !== kind) continue;
    if (!link.item.startsWith(`${kind}/`)) continue;
    const path = link.item.slice(kind.length + 1);
    const targets = findFileItems(source, kind, pathsLister([path]), []).get(path) ?? [];
    for (const target of targets) {
      if (target.agent !== link.agent) continue;
      if (targetPath(ctx.kinds, kind, target) === destination)
        approved.set(path, [...(approved.get(path) ?? []), target]);
    }
  }
  return approved;
}

function reviewFileRemovals(
  source: VendoredSource,
  kind: ItemKind,
  ctx: SourceContext,
  approved: ReadonlyMap<string, FileTarget[]>,
  root: string,
  list: FileLister,
): Map<string, FileTarget[]> {
  const prior = new Map(approved);
  if (kind === "instructions") {
    for (const [destination, link] of Object.entries(ctx.fileLinks ?? {})) {
      if (link.source !== source.id || link.kind !== kind) continue;
      if (!link.item.startsWith(`${kind}/`)) continue;
      const target = { agent: link.agent };
      if (targetPath(ctx.kinds, kind, target) !== destination) continue;
      const path = link.item.slice(kind.length + 1);
      prior.set(path, [...(prior.get(path) ?? []), target]);
    }
  }
  const removals = new Map<string, FileTarget[]>();
  for (const [path, targets] of prior) {
    if (list(path).includes(path)) continue;
    if (kind !== "instructions") {
      removals.set(path, targets);
      continue;
    }
    const missing = pathsLister([path]);
    const matching = findFileItems(source, kind, missing, []).get(path) ?? [];
    const unique = findFileItems(source, kind, (base) => [...list(base), ...missing(base)], []);
    const retained = matching.filter(
      ({ agent }) =>
        approved.get(path)?.some((target) => target.agent === agent) ||
        (targets.some((target) => target.agent === agent) &&
          unique.get(path)?.some((target) => target.agent === agent)),
    );
    if (retained.length) removals.set(path, retained);
  }
  return removals;
}

/**
 * Keeps a vendored source's files in its store, each kind in `<store>/<kind>`, as its skills are
 * kept: an edited copy holds the update, review mode waits for `update`, and an item the
 * manifest no longer names goes unless it has edits. Without `root` (offline, or the fetch failed)
 * the store keeps what it has.
 */
export function vendoredFiles(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  root?: string,
  version?: string,
) {
  if (source.kind === "index") return;
  const firstRun = !state.fetchedAt;
  const reviewing = source.update === "review" && !ctx.apply;
  for (const kind of fileKindsOf(source, state)) {
    const { view, records } = itemsView(state, kind);
    const kindCtx = { ...ctx, storeDir: join(ctx.storeDir, kind) };
    const sub = result(source, "unchanged");
    for (const name of new Set([...Object.keys(view.skills), ...Object.keys(view.pending)]))
      if (segmentProblem(name)) {
        delete view.skills[name];
        delete view.pending[name];
      }
    if (!ctx.dryRun) recoverStore(kindCtx.storeDir);
    const rebuilt = rebuildRecords(ctx.places, view, kindCtx.storeDir);
    lookForEdits(source, view, kindCtx, sub);
    const selected = () =>
      findFileItems(source, kind, pathsLister(Object.keys(view.skills).map(itemPath)), []);
    const approved =
      source.update === "review" || kind === "mcp"
        ? approvedTargets(source, kind, records, ctx)
        : undefined;
    const retained = source.update === "review" && !approved ? selected() : approved;
    const list = root ? treeLister(root) : undefined;
    const found = list ? findFileItems(source, kind, list, sub.warnings) : (retained ?? selected());
    const removals =
      root && list && reviewing && retained
        ? reviewFileRemovals(source, kind, ctx, retained, root, list)
        : new Map<string, FileTarget[]>();
    /** Definition texts a dry run takes from the staged copy, which it never moves to the store. */
    const stagedTexts = new Map<string, string | undefined>();
    if (!root) sub.skills = keptSkills(view, kindCtx.storeDir);
    else {
      const staging = ctx.dryRun
        ? mkdtempSync(join(tmpdir(), `${ctx.places.program}-stage-`))
        : join(kindCtx.storeDir, `.stage-${process.pid}`);
      try {
        if (!ctx.dryRun) {
          rmSync(staging, { recursive: true, force: true });
          mkdirSync(staging, { recursive: true });
        }
        const chosen: Found[] = [];
        const staged = new Map<string, string>();
        const heldBack = new Set<string>();
        for (const path of found.keys()) {
          const name = itemName(path);
          const from = join(root, ...path.split("/"));
          if (statSync(from).size > SKILL_LIMITS.bytes) {
            sub.warnings.push(
              `${source.id}: skipped ${itemId(kind, path)}: it is larger than ${SKILL_LIMITS.bytes / 1024 / 1024} MB`,
            );
            if (view.skills[name]) heldBack.add(name);
            continue;
          }
          mkdirSync(join(staging, name), { recursive: true });
          copyFileSync(from, join(staging, name, posix.basename(path)));
          staged.set(name, join(staging, name));
          chosen.push({ name, path: posix.dirname(path) });
        }
        applyVendored(source, view, kindCtx, sub, chosen, staged, {
          rebuilt,
          firstRun,
          earlier: new Map(),
          heldBack,
          reviewRemovals: new Set([...removals.keys()].map(itemName)),
          commit: source.kind === "git" ? version : undefined,
        });
        if (ctx.dryRun && !isFileKind(kind))
          for (const name of [...sub.added, ...sub.updated]) {
            const dir = staged.get(name);
            if (dir !== undefined)
              stagedTexts.set(name, definitionText(join(dir, posix.basename(itemPath(name)))));
          }
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    }
    const fresh = new Set([...sub.added, ...sub.updated]);
    const selectedAgents = dict<string[]>();
    for (const item of sub.skills) {
      const path = itemPath(item.name);
      const file = join(item.dir, posix.basename(path));
      const text = isFileKind(kind)
        ? undefined
        : stagedTexts.has(item.name)
          ? stagedTexts.get(item.name)
          : definitionText(file);
      const agents = found.get(path) ?? removals.get(path) ?? [];
      if (agents.length > 0) selectedAgents[item.name] = agents.map((target) => target.agent);
      out.files.push({
        kind,
        path,
        file,
        agents,
        ...(fresh.has(item.name) ? { updated: true } : {}),
        ...(text === undefined ? {} : { text }),
      });
    }
    if (root && !ctx.dryRun) {
      if (retained || kind === "mcp") records.selected = selectedAgents;
      else delete records.selected;
      if (approved && kind === "instructions") {
        records.instructionGlobs = source.files?.instructions ?? dict();
      } else delete records.instructionGlobs;
    }
    mergeItems(out, sub, kind, [
      ...Object.keys(view.skills),
      ...sub.removed,
      ...sub.skills.map((item) => item.name),
    ]);
    dropKindIfEmpty(state, kind, kindCtx.storeDir, !ctx.dryRun);
  }
}

/**
 * The files of a working clone or local folder, linked where they are. A local folder's are
 * hashed, as its skills are, so hooks hear which changed.
 */
export function inPlaceFiles(
  source: InPlaceSource,
  state: SourceState,
  out: SourceResult,
  root: string,
) {
  const follow = source.kind === "local" || source.followLinks;
  for (const kind of fileKindsOf(source, state)) {
    const found = findFileItems(
      source,
      kind,
      treeLister(root, { inPlace: true, followLinks: follow }),
      out.warnings,
    );
    const before = state.files?.[kind]?.items ?? {};
    const now = dict<{ hashes: Hashes; path: string }>();
    for (const [path, agents] of found) {
      const file = join(root, ...path.split("/"));
      let changed = false;
      if (source.kind === "local") {
        const name = itemName(path);
        const hashes = dict([[posix.basename(path), sha256(readFileSync(file))]]);
        now[name] = { hashes, path: posix.dirname(path) };
        changed = changedFiles(before[name]?.hashes ?? {}, hashes).length > 0;
        if (changed) out.changed.push(path);
      }
      const text = isFileKind(kind) ? undefined : definitionText(file);
      out.files.push({
        kind,
        path,
        file,
        agents,
        ...(changed ? { updated: true } : {}),
        ...(text === undefined ? {} : { text }),
      });
    }
    if (source.kind !== "local") continue;
    for (const name of Object.keys(before)) if (!now[name]) out.changed.push(itemPath(name));
    if (Object.keys(now).length > 0)
      (state.files ??= {})[kind] = { items: now, pending: state.files?.[kind]?.pending ?? dict() };
    else if (state.files) {
      delete state.files[kind];
      if (Object.keys(state.files).length === 0) delete state.files;
    }
  }
  if (source.kind === "local" && out.status === "unchanged" && out.changed.length > 0)
    out.status = "updated";
}
