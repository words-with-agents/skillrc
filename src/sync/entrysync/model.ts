// What every part of the entry sync shares: the report, the definitions the manifest's sources
// give, the ledger of records a sync reads and saves, and what the JSON hook files have in common.
import { type Places } from "fleethosts/places";
import {
  dict,
  editConfigFile,
  type EntryDecision,
  type EntryRecord,
  hashValue,
  isRecord,
  type KeyEdit,
  tildify,
} from "../../io/index.ts";
import {
  HOOK_DEF_AGENTS,
  type HookDefAgent,
  type HookEvents,
  HookFileError,
  hookMark,
  McpFileError,
  type McpServer,
  parseHookFile,
  parseMcpFile,
} from "../../definitions/index.ts";
import { type FileEntry } from "../files.ts";
import { type AgentKinds } from "../plan.ts";
import { type OwnedEntry } from "../state.ts";

export interface EntriesReport {
  /** Entries the program owns after this sync. */
  total: number;
  /** Entry ids written this sync, new or written again after they went missing. */
  added: string[];
  updated: string[];
  removed: string[];
  /** Entries that already held the manifest's value, which the program now owns. */
  adopted: string[];
  /** Entries edited since the program wrote them: neither overwritten nor pruned. */
  held: { id: string; file: string }[];
  /** Keys the program would write that hold a value it did not write, left as they are. */
  foreign: { id: string; file: string }[];
  /** Codex hooks written new or changed, which Codex runs only once approved in /hooks. */
  review: string[];
  /** Files not edited this sync (locked, or changed meanwhile), tried again on the next. */
  skipped: string[];
  /** Servers a later source defines that an earlier one has; the first source wins. */
  shadowed: { skill: string; winner: string; loser: string }[];
  warnings: string[];
  errors: string[];
}

export function emptyReport(): EntriesReport {
  return {
    total: 0,
    added: [],
    updated: [],
    removed: [],
    adopted: [],
    held: [],
    foreign: [],
    review: [],
    skipped: [],
    shadowed: [],
    warnings: [],
    errors: [],
  };
}

/** A source as the sync left it: its definition files, and whether it failed. */
export interface EntrySource {
  id: string;
  files: readonly FileEntry[];
  error?: string;
}

/** What the manifest's sources define, first source first. */
export interface Definitions {
  servers: Record<string, McpServer>;
  /** The source of each server name, including ones whose definition has a mistake. */
  owner: Map<string, string>;
  /** Server names whose definition has a mistake: their entries stay as they are. */
  broken: Set<string>;
  hooks: Record<HookDefAgent, Record<string, HookEvents>>;
  /** Sources whose MCP entries stay as last synced: they failed, or their file does not read. */
  frozenMcp: Set<string>;
  /** Likewise for each agent's hooks. */
  frozenHooks: Record<HookDefAgent, Set<string>>;
  shadowed: EntriesReport["shadowed"];
  warnings: string[];
}

/** One value per hook agent; adding an agent to `HOOK_DEF_AGENTS` fails to compile until it is here. */
function perAgent<T>(make: () => T): Record<HookDefAgent, T> {
  return {
    "claude-code": make(),
    codex: make(),
    grok: make(),
    "gemini-cli": make(),
    cursor: make(),
  };
}

const isHookDefAgent = (agent: string): agent is HookDefAgent =>
  HOOK_DEF_AGENTS.some((known) => known === agent);

/** The first source to name a server keeps it; a later one is shadowed. */
function claim(defs: Definitions, name: string, source: string, server?: McpServer) {
  const winner = defs.owner.get(name);
  if (winner !== undefined) {
    if (winner !== source) defs.shadowed.push({ skill: `mcp/${name}`, winner, loser: source });
    return;
  }
  defs.owner.set(name, source);
  if (server) defs.servers[name] = server;
  else defs.broken.add(name);
}

// A source that did not sync still holds the names it last synced, so a later source's server
// of the same name doesn't replace them.
function freezeMcp(defs: Definitions, records: readonly [string, OwnedEntry][], source: string) {
  defs.frozenMcp.add(source);
  const names = new Set<string>();
  for (const [id, record] of records)
    if (id.startsWith("mcp/") && record.source === source)
      names.add(id.slice(id.indexOf("/", "mcp/".length) + 1));
  for (const name of [...names].sort()) claim(defs, name, source);
}

function collectMcp(
  places: Places,
  defs: Definitions,
  records: readonly [string, OwnedEntry][],
  source: string,
  entry: FileEntry,
  at: string,
) {
  if (!entry.agents.some(({ agent }) => agent === "*")) return;
  if (entry.text === undefined) {
    defs.warnings.push(`${at} could not be read, so its MCP servers stay as last synced`);
    freezeMcp(defs, records, source);
    return;
  }
  let parsed;
  try {
    parsed = parseMcpFile(places, entry.text, at);
  } catch (error) {
    if (!(error instanceof McpFileError)) throw error;
    defs.warnings.push(`${error.message}; its MCP servers stay as last synced`);
    freezeMcp(defs, records, source);
    return;
  }
  for (const problem of parsed.problems) {
    defs.warnings.push(`${problem.message}; that server stays as last synced`);
    claim(defs, problem.server, source);
  }
  for (const [name, server] of Object.entries(parsed.servers)) claim(defs, name, source, server);
}

function collectHooks(defs: Definitions, source: string, entry: FileEntry, at: string) {
  for (const { agent } of entry.agents) {
    if (!isHookDefAgent(agent)) continue;
    try {
      if (entry.text === undefined) throw new HookFileError(`${at} could not be read`);
      defs.hooks[agent][source] = parseHookFile(agent, entry.text, at);
    } catch (error) {
      if (!(error instanceof HookFileError)) throw error;
      defs.warnings.push(`${error.message}; its ${agent} hooks stay as last synced`);
      defs.frozenHooks[agent].add(source);
    }
  }
}

/** What the sources define; `records` are the entries the program owns, which a failed source keeps. */
export function collect(
  places: Places,
  sources: readonly EntrySource[],
  records: readonly [string, OwnedEntry][],
): Definitions {
  const defs: Definitions = {
    servers: dict(),
    owner: new Map(),
    broken: new Set(),
    hooks: perAgent(() => dict<HookEvents>()),
    frozenMcp: new Set(),
    frozenHooks: perAgent(() => new Set<string>()),
    shadowed: [],
    warnings: [],
  };
  for (const source of sources) {
    if (source.error) {
      freezeMcp(defs, records, source.id);
      for (const agent of HOOK_DEF_AGENTS) defs.frozenHooks[agent].add(source.id);
      continue;
    }
    for (const entry of source.files) {
      const at = `${source.id}: ${entry.path}`;
      if (entry.kind === "mcp") collectMcp(places, defs, records, source.id, entry, at);
      else if (entry.kind === "agentHooks") collectHooks(defs, source.id, entry, at);
    }
  }
  return defs;
}

export const writes = (
  decision: EntryDecision,
): decision is Extract<EntryDecision, { action: "write" | "update" | "re-add" }> =>
  decision.action === "write" || decision.action === "update" || decision.action === "re-add";

/** A written entry's value where it is text: a plugin file or a Grok hook file. */
export function textValue(decision: { value: unknown }): string {
  if (typeof decision.value !== "string") throw new TypeError("a file's value is its text");
  return decision.value;
}

/** The records a sync reads, and the ones it will save. */
export class Ledger {
  readonly records: Readonly<Record<string, OwnedEntry>>;
  readonly report: EntriesReport;
  readonly next: Record<string, OwnedEntry>;
  readonly confirmed = new Set<string>();

  constructor(records: Readonly<Record<string, OwnedEntry>>, report: EntriesReport) {
    this.records = records;
    this.report = report;
    this.next = dict(Object.entries(records));
  }

  /** The program's record of `id`, when it is for `file`. */
  record(id: string, file: string): OwnedEntry | undefined {
    const record = Object.hasOwn(this.records, id) ? this.records[id] : undefined;
    return record?.file === file ? record : undefined;
  }

  /** The records whose id starts with `prefix`. */
  owned(prefix: string): [string, OwnedEntry][] {
    return Object.entries(this.records).filter(([id]) => id.startsWith(prefix));
  }

  ids(prefix: string): string[] {
    return this.owned(prefix).map(([id]) => id);
  }

  /** Takes what was done with `id` into the records and the report. */
  settle(
    id: string,
    file: string,
    decision: EntryDecision,
    owner: Omit<OwnedEntry, keyof EntryRecord>,
  ) {
    const { report } = this;
    switch (decision.action) {
      case "write":
      case "re-add":
      case "update":
        this.confirmed.add(id);
        this.next[id] = { ...decision.record, ...owner };
        (decision.action === "update" ? report.updated : report.added).push(id);
        return;
      case "keep":
      case "adopt":
        this.confirmed.add(id);
        this.next[id] = { ...decision.record, ...owner };
        if (decision.action === "adopt") report.adopted.push(id);
        return;
      case "prune":
        delete this.next[id];
        report.removed.push(id);
        return;
      case "hold":
        report.held.push({ id, file });
        return;
      case "foreign":
        delete this.next[id];
        report.foreign.push({ id, file });
        return;
      default:
        delete this.next[id];
    }
  }

  /** A file that was not edited, to try again next sync: its records stay. */
  skip(file: string, why: string) {
    this.report.skipped.push(file);
    this.report.warnings.push(why);
  }
}

/** What each agent's hook step gets. */
export interface HookCtx {
  places: Places;
  kinds: Readonly<Record<string, AgentKinds>>;
  defs: Definitions;
  /** The agents the manifest chose. */
  chosen: ReadonlySet<string>;
  dryRun: boolean;
}

/** The definitions an agent gets: none when it is not chosen. */
export const hookDefinitions = (ctx: HookCtx, agent: HookDefAgent) =>
  ctx.chosen.has(agent) ? ctx.defs.hooks[agent] : dict<HookEvents>();

export const changedWhileWriting = (places: Places, path: string) =>
  `${tildify(path)} changed while ${places.program} was writing it; ${places.program} will try again on the next sync`;

// What the JSON hook files of Codex, Gemini CLI and Cursor share: the program's groups or items
// carry `"x-hook-owner:<program>": "<definition>"` (`hookMark`), and each id ends in the nth slot
// of its definition's event.

/** Appends to the list under `key`. */
export function append<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** `text` before and after its last `/`. */
export function splitLast(text: string): [string, string] {
  const cut = text.lastIndexOf("/");
  return [text.slice(0, cut), text.slice(cut + 1)];
}

export interface OwnedGroup {
  index: number;
  group: unknown;
}

/** The groups each definition has under each event of the file, as `<definition>/<event>`, in file order. */
export function ownedGroups(places: Places, root: Record<string, unknown> | undefined) {
  const owned = new Map<string, OwnedGroup[]>();
  const hooks = root?.hooks;
  if (!isRecord(hooks)) return owned;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const [index, group] of groups.entries()) {
      const owner = isRecord(group) ? group[hookMark(places)] : undefined;
      if (typeof owner !== "string" || owner === "") continue;
      append(owned, `${owner}/${event}`, { index, group });
    }
  }
  return owned;
}

/**
 * One-time cleanup of fleetrc 0.2's bare-program markers for known, unfrozen definitions.
 * When an event has saved records, each candidate needs its own matching hash; otherwise the
 * entire definition/event is held. Without event records the old marker alone is sufficient.
 */
export function oldMarkedItems(
  places: Places,
  root: Record<string, unknown> | undefined,
  target: { ledger: Ledger; prefix: string; file: string },
  definitions: Readonly<Record<string, HookEvents>>,
  frozen: ReadonlySet<string>,
) {
  const remove = new Map<string, Set<number>>();
  const hold = new Map<string, string[]>();
  const hooks = root?.hooks;
  if (!isRecord(hooks)) return { remove, hold };
  const { ledger, prefix, file } = target;
  const known = new Set(Object.keys(definitions));
  const recorded = new Map<string, [string, OwnedEntry][]>();
  for (const [id, record] of ledger.owned(prefix)) {
    if (record.file !== file) continue;
    const [key] = splitLast(id.slice(prefix.length));
    known.add(splitLast(key)[0]);
    append(recorded, key, [id, record]);
  }
  const mark = hookMark(places);
  for (const [event, items] of Object.entries(hooks)) {
    if (!Array.isArray(items)) continue;
    const candidates = new Map<string, number[]>();
    for (const [index, item] of items.entries()) {
      const name = isRecord(item) ? item[places.program] : undefined;
      if (
        typeof name !== "string" ||
        name === "" ||
        Object.hasOwn(item, mark) ||
        !known.has(name) ||
        frozen.has(name)
      )
        continue;
      append(candidates, name, index);
    }
    for (const [name, indices] of candidates) {
      const key = `${name}/${event}`;
      const records = recorded.get(key);
      if (records) {
        const remaining = new Map<string, number>();
        for (const [, { hash }] of records) remaining.set(hash, (remaining.get(hash) ?? 0) + 1);
        const matches = indices.every((index) => {
          const hash = hashValue(items[index]);
          const count = remaining.get(hash) ?? 0;
          if (count === 0) return false;
          remaining.set(hash, count - 1);
          return true;
        });
        if (!matches) {
          hold.set(
            key,
            records.map(([id]) => id),
          );
          continue;
        }
      }
      const removed = remove.get(event) ?? new Set<number>();
      for (const index of indices) removed.add(index);
      remove.set(event, removed);
    }
  }
  return { remove, hold };
}

/** The report line for the old items `oldMarkedItems` found under `event`. */
export const oldMarkedRemoved = (places: Places, file: string, event: string) =>
  `${tildify(file)}: removed the hooks.${event} entries keyed "${places.program}", which an older ${places.program} wrote`;

/** How many slots each `<definition>/<event>` has records for. */
export function recordedSlots(ledger: Ledger, prefix: string) {
  const recorded = new Map<string, number>();
  for (const id of ledger.ids(prefix)) {
    const [key, nth] = splitLast(id.slice(prefix.length));
    recorded.set(key, Math.max(recorded.get(key) ?? 0, Number(nth) + 1));
  }
  return recorded;
}

/** Every `<definition>/<event>` the file, the records or the definitions have, in order. */
export function hookKeys(
  owned: ReadonlyMap<string, unknown>,
  recorded: ReadonlyMap<string, number>,
  definitions: Readonly<Record<string, HookEvents>>,
) {
  const keys = new Set([...owned.keys(), ...recorded.keys()]);
  for (const [name, events] of Object.entries(definitions))
    for (const event of Object.keys(events)) keys.add(`${name}/${event}`);
  return [...keys].sort();
}

/** What `name` wants under `event`, each item marked as the definition's. */
export function wantedItems(
  places: Places,
  definitions: Readonly<Record<string, HookEvents>>,
  name: string,
  event: string,
) {
  return ((Object.hasOwn(definitions, name) ? definitions[name]?.[event] : undefined) ?? []).map(
    (item) => ({ [hookMark(places)]: name, ...item }),
  );
}

/** An entry settled once its file's edit went through. */
export interface HookDone {
  id: string;
  decision: EntryDecision;
  source: string;
}

/** Takes an edit's outcome into the report; true when it was made, so its entries settle. */
export function reportEdit(
  ledger: Ledger,
  file: string,
  result: { error?: string; skipped?: string },
  refused?: string,
): boolean {
  if (refused) ledger.report.errors.push(refused);
  else if (result.error) ledger.report.errors.push(result.error);
  else if (result.skipped) ledger.skip(file, result.skipped);
  else return true;
  return false;
}

/** What planning an edit of a hooks file decided. */
export interface HookPlan {
  edits: KeyEdit[];
  /** The entries to settle once the edit went through. */
  done: HookDone[];
  /** Records preserved as a group when legacy items could not be verified. */
  held?: readonly string[];
  /** Why the file was left alone. */
  refused?: string;
  /** Lines the report gets once the edit went through. */
  notes?: string[];
}

/** Edits a JSON hooks file by `plan`; the entries to settle, none when the file was not edited. */
export function editHookFile(
  ctx: HookCtx,
  ledger: Ledger,
  file: string,
  format: "json" | "jsonc",
  plan: (root: Record<string, unknown> | undefined) => HookPlan,
): HookDone[] {
  let last: HookPlan = { edits: [], done: [] };
  const result = editConfigFile(
    ctx.places,
    file,
    (root) => {
      last = plan(root);
      return last.edits;
    },
    { format, create: true, dryRun: ctx.dryRun },
  );
  if (!reportEdit(ledger, file, result, last.refused)) return [];
  for (const id of last.held ?? []) ledger.report.held.push({ id, file });
  ledger.report.warnings.push(...(last.notes ?? []));
  return last.done;
}
