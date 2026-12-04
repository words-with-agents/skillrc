import { existsSync, realpathSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { type Places, placePaths } from "fleethosts/places";
import {
  findName,
  nameKey,
  globBase,
  inside,
  isErrno,
  lstat,
  UserError,
  tildify,
} from "../../io/index.ts";
import { itemName, itemPath, parseItemId } from "../files.ts";
import {
  type Fork,
  type InPlaceSource,
  isVendored,
  type ItemKind,
  type Plan,
  type Source,
} from "../plan.ts";
import { storePaths } from "../sources.ts";
import { loadState, type InstalledCopy, type PendingUpdate, type State } from "../state.ts";
import { activeMergeRecovery } from "./recovery.ts";

export interface Located {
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
export function kept(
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

export async function locate(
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
export function linkedDir(state: State, name: string): string {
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
