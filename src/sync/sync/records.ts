import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Places, placePaths } from "fleethosts/places";
import {
  changedFiles,
  type DesiredLink,
  dict,
  dirSnapshot,
  errorText,
  hashDir,
  inside,
  linkOnPath,
  lstat,
  recordFile,
  moveDir,
  nameKey,
  readTargetManifest,
  resolvedHashes,
  sameTree,
  type TreeSnapshot,
  UserError,
  writeJson,
  tildify,
} from "../../io/index.ts";
import { activeMergeRecovery } from "../edits.ts";
import { itemId, itemName, itemPath, parseItemId } from "../files.ts";
import { ITEM_KINDS, type Plan } from "../plan.ts";
import type { SourceResult } from "../sources.ts";
import type { Report } from "../report.ts";
import type { State } from "../state.ts";

/** Match disappearing names to the winners in report order, within the same source. */
export function skillRenames(
  state: State,
  winners: ReadonlyMap<string, DesiredLink>,
  byKey: ReadonlyMap<string, DesiredLink>,
): Report["renamed"] {
  const added = [...winners.keys()].filter((name) => !state.skills[name]);
  if (!added.length) return [];
  const previous = new Map<string, string>();
  for (const from of Object.keys(state.skills)) {
    if (winners.has(from)) continue;
    const winner = byKey.get(nameKey(from));
    if (winner && winner.source === state.skills[from]!.source && !previous.has(winner.name))
      previous.set(winner.name, from);
  }
  const renamed: Report["renamed"] = [];
  for (const to of added) {
    const from = previous.get(to);
    if (from !== undefined) renamed.push({ from, to });
  }
  return renamed;
}

function latestTime(previous: string | undefined, next: string): string;
function latestTime(previous: string, next?: string): string;
function latestTime(previous?: string, next?: string): string | undefined;
function latestTime(previous?: string, next?: string): string | undefined {
  return previous === undefined || (next !== undefined && next > previous) ? next : previous;
}

export function checkpointSkillChanges(state: State, result: SourceResult, now: string) {
  const all = result.changed.length > 0 && (result.kind === "clone" || result.kind === "local");
  if (!all && result.updated.length === 0 && result.added.length === 0) return;
  const changes = ((state.skillChanges ??= dict())[result.id] ??= { skills: dict() });
  if (all) changes.all = latestTime(changes.all, now);
  for (const name of [...result.updated, ...result.added])
    changes.skills[name] = latestTime(changes.skills[name], now);
}

export function recordSkills(
  state: State,
  winners: Map<string, DesiredLink>,
  now: string,
  publishedAt: string,
  renamed: Report["renamed"],
) {
  const arrivals = new Map(renamed.map(({ from, to }) => [to, state.skills[from]!.addedAt]));
  let changed: string | undefined;
  for (const [name, link] of winners) {
    const record = state.skills[name];
    const changes = state.skillChanges?.[link.source];
    const touched = latestTime(changes?.skills[name], changes?.all);
    if (!record) {
      // Renamed only in case or Unicode form: the same skill, so it keeps when it arrived.
      const changedAt = touched ?? now;
      const addedAt = arrivals.get(name) ?? publishedAt;
      state.skills[name] = { source: link.source, dir: link.target, addedAt, changedAt };
      changed = latestTime(changed, changedAt);
    } else if (record.source !== link.source || record.dir !== link.target || touched) {
      const changedAt =
        record.source === link.source && record.dir === link.target
          ? latestTime(record.changedAt, touched)
          : now;
      Object.assign(record, { source: link.source, dir: link.target, changedAt });
      changed = latestTime(changed, changedAt);
    }
  }
  for (const name of Object.keys(state.skills)) {
    if (winners.has(name)) continue;
    delete state.skills[name];
    changed = latestTime(changed, now);
  }
  delete state.skillChanges;
  if (changed !== undefined) state.lastChange = latestTime(state.lastChange, changed);
}

/**
 * An edited copy in an agent folder (`--copy`) is an edit of its skill: the files it changed go
 * into the folder it was copied from, the store or the folder linked in place, so every agent
 * shows the edit, sync holds upstream changes for it, and `status`, `diff` and `merge` find it.
 * When that folder changed too since the copy was made, both stay as they are and the link step
 * warns. Returns what to tell the user.
 */
export function adoptCopyEdits(
  places: Places,
  dirs: readonly string[],
  dryRun: boolean,
  errors: string[],
  previewLimitations: string[],
  unchangedSnapshots?: Map<string, TreeSnapshot>,
): string[] {
  const said: string[] = [];
  for (const dir of dirs) {
    if (!existsSync(join(dir, recordFile(places)))) continue;
    try {
      const manifest = readTargetManifest(places, dir);
      let changed = false;
      for (const [name, record] of Object.entries(manifest.links)) {
        if (record.kind !== "copy" || !record.hashes) continue;
        const copy = join(dir, name);
        try {
          if (!lstat(copy)?.isDirectory() || !lstat(record.target)?.isDirectory()) continue;
          const snap = dirSnapshot(places, copy);
          const now = snap.hashes;
          if (sameTree(record.hashes, now)) {
            unchangedSnapshots?.set(copy, snap);
            continue;
          }
          const files = changedFiles(record.hashes, now);
          if (!sameTree(resolvedHashes(places, record.target, record.root), record.hashes))
            continue;
          // A link moves as the file it points to, and a linked SKILL.md in place stays a link.
          if (files.some((file) => lstat(join(record.target, file))?.isSymbolicLink())) continue;
          // An edit goes into the source folder itself, never through a link on the way to it:
          // a link the copy left out may lead out of the source.
          const through = files.find(
            (file) => linkOnPath(copy, file) || linkOnPath(record.target, file),
          );
          const { root } = record;
          const outside =
            root !== undefined && !inside(realpathSync(root), realpathSync(record.target));
          if (through !== undefined || outside) {
            said.push(
              `${tildify(copy)} has local edits that could not be moved: ${outside ? `${tildify(record.target)} is outside ${tildify(root)}` : `${through} is behind a link in ${tildify(record.target)}`}`,
            );
            continue;
          }
          if (dryRun) {
            const note = `would move the edits in ${tildify(copy)} (${files.join(", ")}) into ${tildify(record.target)}, which every agent shows`;
            said.push(note);
            previewLimitations.push(note);
            continue;
          }
          for (const file of files) {
            const to = join(record.target, file);
            if (now[file] === undefined) rmSync(to, { force: true });
            else {
              mkdirSync(dirname(to), { recursive: true });
              copyFileSync(join(copy, file), to);
            }
          }
          record.hashes = now;
          changed = true;
          said.push(
            `${tildify(copy)} had local edits (${files.join(", ")}); they are now edits of ${name} in ${tildify(record.target)}, which every agent shows`,
          );
        } catch (error) {
          said.push(
            `${tildify(copy)} has local edits that could not be moved: ${errorText(error)}`,
          );
        }
      }
      if (changed) writeJson(join(dir, recordFile(places)), manifest);
    } catch (error) {
      errors.push(`${tildify(dir)}: could not adopt copied edits: ${errorText(error)}`);
    }
  }
  return said;
}

export function checkStoreRecovery(places: Places, id: string, command: string) {
  const store = placePaths(places).store(id);
  for (const kind of [undefined, ...ITEM_KINDS]) {
    const parent = kind === undefined ? join(store, "live") : join(store, kind, "live");
    if (!existsSync(parent)) continue;
    for (const name of readdirSync(parent)) {
      const live = join(parent, name);
      if (!lstat(live)?.isDirectory()) continue;
      const recovery = activeMergeRecovery(places, live);
      if (recovery !== undefined) {
        const item = kind === undefined ? name : itemId(kind, itemPath(name));
        throw new UserError(
          `${item} has an interrupted merge at ${recovery}; restore ${id} to the manifest if removed, then run \`${command} merge ${item}\` before syncing this source`,
        );
      }
    }
  }
}

/**
 * Forgets the vendored copies of a source the manifest no longer declares, or no longer vendors
 * (`why` says which). Every copy in the store moves to the backup folder first when it has local
 * edits, or has no install record to tell: a sync killed before it saved state.json leaves copies
 * without one, which the user may have edited since. Unedited ones are deleted with the store.
 * Returns what to tell the user.
 */
export function retireStore(
  places: Places,
  id: string,
  state: State,
  backupRoot: string,
  why: string,
): string[] {
  const said: string[] = [];
  const store = placePaths(places).store(id);
  const sourceState = state.sources[id];
  // Skills, then each kind of file, whose folders in the store hold one file each.
  const parts = [
    {
      dir: store,
      records: sourceState?.skills ?? {},
      backup: join(backupRoot, id),
      name: (n: string) => n,
    },
    ...ITEM_KINDS.map((kind) => ({
      dir: join(store, kind),
      records: sourceState?.files?.[kind]?.items ?? {},
      backup: join(backupRoot, id, kind),
      name: (n: string) => itemId(kind, itemPath(n)),
    })),
  ];
  for (const part of parts) {
    const liveDir = join(part.dir, "live");
    const onDisk = existsSync(liveDir) ? readdirSync(liveDir) : [];
    for (const name of onDisk) {
      const live = join(liveDir, name);
      if (!lstat(live)?.isDirectory()) continue;
      const record = Object.hasOwn(part.records, name) ? part.records[name] : undefined;
      const files = record ? changedFiles(record.hashes, hashDir(places, live)) : [];
      if (record && files.length === 0) continue;
      const to = join(part.backup, name);
      moveDir(places, live, to);
      said.push(
        record
          ? `${why}; ${part.name(name)} had local edits (${files.join(", ")}), so it was moved to ${tildify(to)}`
          : `${why}; ${part.name(name)} had no install record to tell whether it was edited, so it was moved to ${tildify(to)}`,
      );
    }
  }
  rmSync(store, { recursive: true, force: true });
  delete state.sources[id];
  return said;
}

/** The source a file's item id names in the store, the first in the manifest that keeps it. */
export function itemSource(state: State, loaded: Plan, id: string): string | undefined {
  const item = parseItemId(id);
  if (!item) return undefined;
  const key = itemName(item.path);
  return loaded.sources.find((source) => {
    const files = state.sources[source.id]?.files?.[item.kind];
    return files && (Object.hasOwn(files.items, key) || Object.hasOwn(files.pending, key));
  })?.id;
}

/** Each `<source>:<file>` a result changed. */
export const changesOf = (result: SourceResult) =>
  result.changed.map((file) => `${result.id}:${file}`);
