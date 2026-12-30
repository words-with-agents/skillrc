import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { type Places, placePaths } from "fleethosts/places";
import {
  dict,
  type EntryRecord,
  fileStamp,
  type Hashes,
  isRecord,
  JsonFileError,
  readJson,
  sameValue,
  writeJson,
  tildify,
} from "../io/index.ts";
import { writeJsonAndGetText } from "../io/fs.ts";
import {
  type FileKind,
  isFileKind,
  isItemKind,
  type ItemKind,
  isVendoredKind,
  type Source,
} from "./plan.ts";
import { skillRecord, type SkillRecord } from "./skill-record.ts";

/** An archive a well-known index lists, as it was downloaded, checked and measured unpacked. */
export interface IndexArchive {
  /** The digest the index gives, which the download matched. */
  digest: string;
  files: number;
  bytes: number;
  /** Path segments of its deepest file. */
  depth: number;
}

/** A vendored skill as the program last installed it: the merge base for local edits. */
export interface InstalledCopy {
  hashes: Hashes;
  /** Folder of the skill inside its source, when the source has a tree. */
  path?: string;
  commit?: string | null;
  /** npm package version the copy was last applied from; none for a copy saved before this. */
  version?: string;
  npmPackageKey?: string;
  /** The index archive the copy was installed from. */
  archive?: IndexArchive;
}

export interface PendingUpdate {
  /** `review`: the source waits for `update`; `edited`: the local copy has edits. */
  reason: "review" | "edited";
  since: string;
  path?: string;
  commit?: string;
  /** npm package version of the held update. */
  version?: string;
  npmPackageKey?: string;
  tree?: string;
}

export interface SourceState {
  kind: Source["kind"];
  /** Commit of the last fetch (git) or of the working clone's HEAD. */
  commit?: string;
  /** Fingerprint of the Git repository, ref and glob at the last successful discovery. */
  gitDiscovery?: string;
  /** The last Git commit and discovery fingerprint were verified to yield no skills. */
  gitEmpty?: true;
  /** npm package version. */
  version?: string;
  /** Effective registry hash and package name for the recorded npm version. */
  npmPackageKey?: string;
  fetchedAt?: string;
  /** Archives of the index's skills that `include` or `exclude` leaves out, by skill. */
  leftOut?: Record<string, IndexArchive>;
  skills: Record<string, InstalledCopy>;
  pending: Record<string, PendingUpdate>;
  /**
   * Files of each kind (instructions, subagents, commands, and the `mcp` and `agentHooks`
   * definitions), by item name; see files.ts.
   */
  files?: Partial<Record<ItemKind, FileItems>>;
}

/** A source's files of one kind, kept as its skills are: install records and held updates. */
export interface FileItems {
  items: Record<string, InstalledCopy>;
  pending: Record<string, PendingUpdate>;
  /** Validated agents for approved review-mode items, even if no link was made. */
  selected?: Record<string, string[]>;
  /** Instruction globs validated against the source when the selections were recorded. */
  instructionGlobs?: Record<string, string>;
}

/** A file the program linked (or copied) into an agent's folder, by the path it is at. */
export interface FileLink {
  source: string;
  kind: FileKind;
  /** The item, `<kind>/<path in the source>`. */
  item: string;
  agent: string;
  /** The file it links to. */
  target: string;
  link: "symlink" | "copy";
  /** For a copy: its hash as written, to tell an edited copy from a stale one. */
  hash?: string;
}

/** What the last sync found upstream of a fork (the manifest's `forks`). */
export interface ForkState {
  /** The fork's `base` when it was checked; none when the manifest gives none. */
  base?: string;
  /** The upstream commit checked. */
  upstream: string;
  /** A hash of the skill's folder at `upstream`, so a new version is told apart from the last one. */
  tree: string;
  /** Files of the skill that changed upstream between `base` and `upstream`; none when it did not move. */
  files: string[];
}

export interface State {
  version: 1;
  sources: Record<string, SourceState>;
  skills: Record<string, SkillRecord>;
  forks?: Record<string, ForkState>;
  /** Last time any linked skill was added, removed or changed. */
  lastChange?: string;
  /** The manifest's timer schedule a sync last said differs from the installed timer's. */
  timerNotice?: string;
  /** Skills `merge` left conflict markers in, until `merge` runs again after they are resolved. */
  conflicts?: Record<string, MergeConflict>;
  /**
   * Changes (`<source>:<file>`) a sync recorded whose hooks have not run yet: a sync stopped before
   * its hooks leaves them for the next one.
   */
  hooksDue?: string[];
  skillChanges?: Record<string, SkillChanges>;
  /** Files linked into agent folders, by their path there. */
  links?: Record<string, FileLink>;
  /**
   * Entries the program merged into agents' config files (MCP servers, hooks), by id, such as
   * `mcp/codex/github`; see entrysync.ts.
   */
  entries?: Record<string, OwnedEntry>;
  /** MCP records outside the current config file, grouped by file and then entry id. */
  otherMcpEntries?: Record<string, Record<string, OwnedEntry>>;
  otherHookEntries?: Record<string, Record<string, OwnedEntry>>;
}

type Ownership = Pick<State, "links" | "entries" | "otherMcpEntries" | "otherHookEntries">;

/** An entry the program wrote, and the source it came from. */
export interface OwnedEntry extends EntryRecord {
  /** Resolved OpenCode config path, used to recover ownership through a surviving alias. */
  configTarget?: string;
  /** The source that defined it; undefined for a file built from several (Claude's hook plugin). */
  source?: string;
  /** For a file built from several definitions: the sources whose definitions it holds. */
  sources?: string[];
}

export interface SkillChanges {
  all?: string;
  skills: Record<string, string>;
}

/** A merge that left conflicts in a skill's copy in use, as git leaves them in a working tree. */
export interface MergeConflict {
  /** The copy agents use, which holds the markers. */
  dir: string;
  /** Files with conflicts, `/`-separated, relative to `dir`. */
  files: string[];
  /**
   * For a conflict git's markers can't show (a binary file, a link, a file deleted upstream), the
   * file merge wrote beside it, relative to `dir`: unresolved until it is deleted.
   */
  markers?: Record<string, string>;
}

const emptyState = (): State => ({ version: 1, sources: dict(), skills: dict() });

/**
 * Reads state.json. A file that does not parse, or has a shape this version does not know (another
 * version wrote it), reads as empty: the sync rebuilds what it can from the store, and vendored
 * copies it cannot vouch for count as edited, so nothing local is overwritten. With `backupInvalid`
 * (a sync that will write a new state), the old file is copied to the backup folder and stays in
 * place until the atomic save, so other invocations still see the same state directory.
 * On Windows, a read-only original is made writable so the atomic save can replace it.
 */
export function loadState(
  places: Places,
  { warnings, backupInvalid = false }: { warnings?: string[]; backupInvalid?: boolean } = {},
): State {
  let raw: unknown;
  try {
    raw = readJson(placePaths(places).state());
  } catch (error) {
    if (!(error instanceof JsonFileError)) throw error;
    if (backupInvalid) backUp(places, "was corrupt", warnings);
    return emptyState();
  }
  if (raw === undefined) return emptyState();
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.sources) || !isRecord(raw.skills)) {
    if (backupInvalid)
      backUp(
        places,
        isRecord(raw) && typeof raw.version === "number" && raw.version !== 1
          ? `is version ${raw.version}, from another ${places.program},`
          : `has a shape ${places.program} does not know,`,
        warnings,
      );
    return emptyState();
  }
  // An older build, or a hand edit, may have left records of another shape inside: each one is
  // read on its own, and one that can't be read is lost, which the sync rebuilds from the store.
  return {
    version: 1,
    sources: records(raw.sources, sourceRecord),
    skills: records(raw.skills, skillRecord),
    ...(isRecord(raw.forks) ? { forks: records(raw.forks, forkRecord) } : {}),
    ...(typeof raw.lastChange === "string" ? { lastChange: raw.lastChange } : {}),
    ...(typeof raw.timerNotice === "string" ? { timerNotice: raw.timerNotice } : {}),
    ...(isRecord(raw.conflicts) ? { conflicts: records(raw.conflicts, conflictRecord) } : {}),
    ...(Array.isArray(raw.hooksDue)
      ? { hooksDue: raw.hooksDue.filter((due): due is string => typeof due === "string") }
      : {}),
    ...(isRecord(raw.skillChanges)
      ? { skillChanges: records(raw.skillChanges, skillChanges) }
      : {}),
    ...loadOwnership(raw),
  };
}

/** An absolute path; on Windows one rooted on the current drive also lacks a stable base. */
const hasKnownBase = (path: string) =>
  isAbsolute(path) && (process.platform !== "win32" || parse(path).root.length > 1);

function readOwnership(raw: Record<string, unknown>): Required<Ownership> {
  const grouped = (value: unknown) =>
    records(value, (group) => (isRecord(group) ? records(group, ownedEntry) : undefined));
  return {
    links: records(raw.links, fileLink),
    entries: records(raw.entries, ownedEntry),
    otherMcpEntries: grouped(raw.otherMcpEntries),
    otherHookEntries: grouped(raw.otherHookEntries),
  };
}

/**
 * The records of `parsed` whose path has a known base, each under its path resolved, so
 * `/a/./b` and `/a/b` are one destination; where two meet, `combine` keeps one.
 */
function resolvedRecords<T>(
  parsed: Record<string, T>,
  combine: (older: T, canonical: T) => T = (_older, canonical) => canonical,
) {
  const kept = dict<T>();
  for (const [path, record] of Object.entries(parsed)) {
    if (!hasKnownBase(path)) continue;
    const file = resolve(path);
    const previous = kept[file];
    kept[file] =
      previous === undefined
        ? record
        : path === file
          ? combine(previous, record)
          : combine(record, previous);
  }
  return kept;
}

/** The entries whose file has a known base, each with its file resolved. */
function resolvedEntries(entries: Record<string, OwnedEntry>) {
  const kept = dict<OwnedEntry>();
  for (const [id, entry] of Object.entries(entries))
    if (hasKnownBase(entry.file)) kept[id] = { ...entry, file: resolve(entry.file) };
  return kept;
}

/** The ownership records state.json holds, without those whose path has no known base. */
function loadOwnership(raw: Record<string, unknown>): Ownership {
  const owned = readOwnership(raw);
  const grouped = (groups: Record<string, Record<string, OwnedEntry>>) => {
    const kept = resolvedRecords(
      Object.fromEntries(
        Object.entries(groups).map(([path, entries]) => [path, resolvedEntries(entries)]),
      ),
      (older, canonical) => Object.assign(dict<OwnedEntry>(), older, canonical),
    );
    for (const [path, entries] of Object.entries(kept))
      if (!Object.keys(entries).length) delete kept[path];
    return kept;
  };
  const active: Required<Ownership> = {
    links: resolvedRecords(owned.links),
    entries: resolvedEntries(owned.entries),
    otherMcpEntries: grouped(owned.otherMcpEntries),
    otherHookEntries: grouped(owned.otherHookEntries),
  };
  return Object.fromEntries(
    Object.entries(active).filter(([, records]) => Object.keys(records).length),
  );
}

function ownedEntry(record: unknown): OwnedEntry | undefined {
  if (!isRecord(record)) return undefined;
  const { file, key, hash } = record;
  if (typeof file !== "string" || typeof key !== "string" || typeof hash !== "string")
    return undefined;
  const sources = Array.isArray(record.sources)
    ? record.sources.filter((source): source is string => typeof source === "string")
    : undefined;
  return {
    file,
    key,
    hash,
    ...strings(record, "source", "configTarget"),
    ...(sources ? { sources } : {}),
  };
}

function fileLink(record: unknown): FileLink | undefined {
  if (!isRecord(record)) return undefined;
  const { source, kind, item, agent, target } = record;
  if (
    typeof source !== "string" ||
    typeof kind !== "string" ||
    !isFileKind(kind) ||
    typeof item !== "string" ||
    typeof agent !== "string" ||
    typeof target !== "string"
  )
    return undefined;
  return {
    source,
    kind,
    item,
    agent,
    target,
    link: record.link === "copy" ? "copy" : "symlink",
    ...strings(record, "hash"),
  };
}

function fileItems(record: unknown): FileItems | undefined {
  if (!isRecord(record)) return undefined;
  return {
    items: records(record.items, installedCopy),
    pending: records(record.pending, pendingUpdate),
    ...(isRecord(record.selected)
      ? {
          selected: records(record.selected, (agents) =>
            Array.isArray(agents) ? agents.filter((agent) => typeof agent === "string") : undefined,
          ),
        }
      : {}),
    ...(isRecord(record.instructionGlobs)
      ? {
          instructionGlobs: records(record.instructionGlobs, (glob) =>
            typeof glob === "string" ? glob : undefined,
          ),
        }
      : {}),
  };
}

function skillChanges(raw: unknown): SkillChanges | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    ...(typeof raw.all === "string" ? { all: raw.all } : {}),
    skills: records(raw.skills, (time) => (typeof time === "string" ? time : undefined)),
  };
}

const SOURCE_KINDS = ["git", "npm", "index", "clone", "local"] as const satisfies Source["kind"][];

const isSourceKind = (kind: unknown): kind is Source["kind"] =>
  SOURCE_KINDS.some((each) => each === kind);

/** The entries of `value` that `read` accepts, as read. */
function records<T>(value: unknown, read: (record: unknown) => T | undefined): Record<string, T> {
  const out = dict<T>();
  if (!isRecord(value)) return out;
  for (const [key, record] of Object.entries(value)) {
    const parsed = read(record);
    if (parsed !== undefined) out[key] = parsed;
  }
  return out;
}

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Optional string fields of `record` that are strings. */
const strings = <K extends string>(record: Record<string, unknown>, ...keys: K[]) => {
  const found: { [P in K]?: string } = {};
  for (const key of keys) {
    const value = text(record[key]);
    if (value) found[key] = value;
  }
  return found;
};

function sourceRecord(record: unknown): SourceState | undefined {
  if (!isRecord(record) || !isSourceKind(record.kind)) return undefined;
  return {
    kind: record.kind,
    ...strings(record, "commit", "gitDiscovery", "version", "npmPackageKey", "fetchedAt"),
    ...(record.gitEmpty === true ? { gitEmpty: true } : {}),
    ...(isRecord(record.leftOut) ? { leftOut: records(record.leftOut, indexArchive) } : {}),
    skills: records(record.skills, installedCopy),
    pending: records(record.pending, pendingUpdate),
    ...(isRecord(record.files) ? { files: itemFiles(record.files) } : {}),
  };
}

/** The files of each kind this version knows. */
function itemFiles(value: Record<string, unknown>) {
  const files = dict<FileItems>();
  for (const [kind, items] of Object.entries(records(value, fileItems)))
    if (isItemKind(kind)) files[kind] = items;
  return files;
}

function indexArchive(record: unknown): IndexArchive | undefined {
  if (!isRecord(record)) return undefined;
  const { digest, files, bytes, depth } = record;
  if (
    typeof digest !== "string" ||
    typeof files !== "number" ||
    typeof bytes !== "number" ||
    typeof depth !== "number"
  )
    return undefined;
  return { digest, files, bytes, depth };
}

function installedCopy(record: unknown): InstalledCopy | undefined {
  if (!isRecord(record) || !isRecord(record.hashes)) return undefined;
  const hashes = dict<string>();
  for (const [file, hash] of Object.entries(record.hashes)) {
    if (typeof hash !== "string") return undefined;
    hashes[file] = hash;
  }
  const archive = indexArchive(record.archive);
  return {
    hashes,
    ...strings(record, "path", "commit", "version", "npmPackageKey"),
    ...(record.commit === null ? { commit: null } : {}),
    ...(archive ? { archive } : {}),
  };
}

function pendingUpdate(record: unknown): PendingUpdate | undefined {
  if (!isRecord(record) || (record.reason !== "review" && record.reason !== "edited"))
    return undefined;
  return {
    reason: record.reason,
    since: text(record.since) ?? new Date(0).toISOString(),
    ...strings(record, "path", "commit", "version", "npmPackageKey", "tree"),
  };
}

/** The prefix of the tree hash a fork record holds; a record without it is computed again. */
export const FORK_TREE_VERSION = "v2:";

function forkRecord(record: unknown): ForkState | undefined {
  if (!isRecord(record)) return undefined;
  const upstream = text(record.upstream);
  const tree = text(record.tree);
  if (!upstream || !tree?.startsWith(FORK_TREE_VERSION)) return undefined;
  const files = Array.isArray(record.files)
    ? record.files.filter((file): file is string => typeof file === "string")
    : [];
  return {
    ...strings(record, "base"),
    upstream,
    tree,
    files,
  };
}

function conflictRecord(record: unknown): MergeConflict | undefined {
  if (!isRecord(record) || !Array.isArray(record.files)) return undefined;
  const dir = text(record.dir);
  if (!dir) return undefined;
  const markers = isRecord(record.markers)
    ? Object.entries(record.markers).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      )
    : [];
  return {
    dir,
    files: record.files.filter((file): file is string => typeof file === "string"),
    ...(markers.length > 0 ? { markers: dict(markers) } : {}),
  };
}

function backUp(places: Places, problem: string, warnings?: string[]) {
  const at = placePaths(places);
  const from = at.state();
  const to = join(at.backup(), `state-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  if (process.platform === "win32") {
    const { mode } = statSync(from);
    if (!(mode & 0o200)) chmodSync(from, mode | 0o200);
  }
  warnings?.push(
    `${tildify(from)} ${problem} so ${places.program} started a new one and kept the old one at ${tildify(to)}`,
  );
}

export const saveState = (places: Places, state: State) =>
  writeJson(placePaths(places).state(), state);

/**
 * Three-way merge of `mine` and `theirs`, two changes of `base`: a part only one side changed takes
 * that side's change, and where both changed it, `mine` wins. Objects are merged key by key down to
 * `depth` levels; deeper, a value is one whole. Each key's value comes from `mine` or `theirs`, so
 * the result has their type.
 */
function merged<T>(base: unknown, mine: T, theirs: T, depth: number): T {
  if (sameValue(mine, base)) return theirs;
  if (sameValue(theirs, base) || depth === 0 || !isRecord(mine) || !isRecord(theirs)) return mine;
  // A null-prototype copy, so a key named `__proto__` stays a key.
  const out = Object.assign(dict<unknown>(), mine);
  for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    const before = isRecord(base) && Object.hasOwn(base, key) ? base[key] : undefined;
    const value = merged(before, mine[key], theirs[key], depth - 1);
    if (value === undefined) Reflect.deleteProperty(out, key);
    else Reflect.set(out, key, value);
  }
  return out;
}

/** state.json as it is on disk now, or undefined when it is missing or does not read. */
function stateOnDisk(places: Places): State | undefined {
  try {
    const raw = readJson(placePaths(places).state());
    return isRecord(raw) && raw.version === 1 && isRecord(raw.sources) && isRecord(raw.skills)
      ? loadState(places)
      : undefined;
  } catch (error) {
    if (error instanceof JsonFileError) return undefined;
    throw error;
  }
}

/** What `StateFile.checkpoint` compares: whether a source was ever fetched counts, not when. */
function checkpointed(state: State, id: string | undefined) {
  if (id === undefined) return state;
  const source = Object.hasOwn(state.sources, id) ? state.sources[id] : undefined;
  const changes = state.skillChanges;
  return [
    { ...source, fetchedAt: source?.fetchedAt !== undefined },
    changes && Object.hasOwn(changes, id) ? changes[id] : undefined,
    state.hooksDue,
  ];
}

/**
 * The state a long run (a sync) holds and saves more than once. Each save reads state.json again
 * and keeps what another writer changed since this run read it, down to each skill's install
 * record, pending update and merge conflict, so a merge or fork that ran meanwhile is not undone.
 * Where both changed one record, this run's wins.
 */
export class StateFile {
  readonly places: Places;
  readonly state: State;
  /** The state as this run last read or saved it. */
  private base: State;
  /** state.json's stamp then, which tells when another writer has replaced the file. */
  private stamp: string;
  /** The text this run last saved, whose state is `base`; none before its first save. */
  private saved: string | undefined;

  constructor(places: Places, state: State) {
    this.places = places;
    this.state = state;
    this.base = JSON.parse(JSON.stringify(state));
    this.stamp = this.stampOnDisk();
  }

  private stampOnDisk() {
    return fileStamp(placePaths(this.places).state()).stamp;
  }

  /**
   * Saves only when a sync stopped now would lose something: a change to the source `id` (without
   * one, to anything), or another writer's, which `save` merges in. A new `fetchedAt` date alone
   * waits for the next save, since each save rewrites the whole file.
   */
  checkpoint(id?: string) {
    if (
      this.stampOnDisk() !== this.stamp ||
      !sameValue(checkpointed(this.state, id), checkpointed(this.base, id))
    )
      this.save();
  }

  /**
   * Whether state.json still holds this run's last save, so there is nothing to merge in. Compares
   * the text, since a write within the clock's resolution of that save can leave the same stamp.
   */
  private holdsLastSave() {
    const file = placePaths(this.places).state();
    return (
      this.saved !== undefined && existsSync(file) && readFileSync(file, "utf8") === this.saved
    );
  }

  save() {
    // State, a source or a skill's record, the source's skills or pending, one skill's record.
    const next = this.holdsLastSave()
      ? this.state
      : merged(this.base, this.state, stateOnDisk(this.places) ?? this.base, 4);
    this.saved = writeJsonAndGetText(placePaths(this.places).state(), next);
    this.stamp = this.stampOnDisk();
    this.base = JSON.parse(this.saved);
    if (next === this.state) return;
    // In place, so whoever holds `state` sees what was merged in.
    const entries = Object.entries(next);
    for (const key of Object.keys(this.state)) Reflect.deleteProperty(this.state, key);
    Object.assign(this.state, Object.fromEntries(entries));
  }
}

/**
 * The state of `source`. A source that moved from one vendored kind to another (git to npm) keeps
 * its install records, which are still the base of the copies in its store.
 */
export function sourceState(state: State, source: Source): SourceState {
  const existing = Object.hasOwn(state.sources, source.id) ? state.sources[source.id] : undefined;
  if (existing && existing.kind === source.kind) return existing;
  if (existing && isVendoredKind(existing.kind) && isVendoredKind(source.kind)) {
    const moved: SourceState = {
      kind: source.kind,
      skills: existing.skills,
      pending: existing.pending,
      ...(existing.files ? { files: existing.files } : {}),
    };
    state.sources[source.id] = moved;
    return moved;
  }
  const fresh: SourceState = { kind: source.kind, skills: dict(), pending: dict() };
  state.sources[source.id] = fresh;
  return fresh;
}
