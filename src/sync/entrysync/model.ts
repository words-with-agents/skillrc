// What every part of the entry sync shares: the report, the definitions the manifest's sources
// give, and the ledger of records a sync reads and saves.
import { dict, type EntryDecision, type EntryRecord } from "../../io/index.ts";
import { type Places } from "fleethosts/places";
import { type FileEntry } from "../files.ts";
import {
  HOOK_DEF_AGENTS,
  type HookDefAgent,
  type HookEvents,
  HookFileError,
  parseHookFile,
  McpFileError,
  type McpServer,
  parseMcpFile,
} from "../../definitions/index.ts";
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

export function collect(
  places: Places,
  sources: readonly EntrySource[],
  records: readonly [string, OwnedEntry][],
): Definitions {
  const defs: Definitions = {
    servers: dict(),
    owner: new Map(),
    broken: new Set(),
    hooks: Object.fromEntries(
      HOOK_DEF_AGENTS.map((agent) => [agent, dict()]),
    ) as Definitions["hooks"],
    frozenMcp: new Set(),
    frozenHooks: Object.fromEntries(
      HOOK_DEF_AGENTS.map((agent) => [agent, new Set<string>()]),
    ) as Definitions["frozenHooks"],
    shadowed: [],
    warnings: [],
  };
  const claim = (name: string, source: string, server?: McpServer) => {
    const winner = defs.owner.get(name);
    if (winner !== undefined) {
      if (winner !== source) defs.shadowed.push({ skill: `mcp/${name}`, winner, loser: source });
      return;
    }
    defs.owner.set(name, source);
    if (server) defs.servers[name] = server;
    else defs.broken.add(name);
  };
  // A source that did not sync still holds the names it last synced, so a later source's server
  // of the same name doesn't replace them.
  const freezeMcp = (source: string) => {
    defs.frozenMcp.add(source);
    const names = new Set<string>();
    for (const [id, record] of records)
      if (id.startsWith("mcp/") && record.source === source)
        names.add(id.slice(id.indexOf("/", "mcp/".length) + 1));
    for (const name of [...names].sort()) claim(name, source);
  };
  for (const source of sources) {
    if (source.error) {
      freezeMcp(source.id);
      for (const agent of HOOK_DEF_AGENTS) defs.frozenHooks[agent].add(source.id);
      continue;
    }
    for (const entry of source.files) {
      const at = `${source.id}: ${entry.path}`;
      if (entry.kind === "mcp") {
        if (!entry.agents.some(({ agent }) => agent === "*")) continue;
        if (entry.text === undefined) {
          defs.warnings.push(`${at} could not be read, so its MCP servers stay as last synced`);
          freezeMcp(source.id);
          continue;
        }
        let parsed;
        try {
          parsed = parseMcpFile(places, entry.text, at);
        } catch (error) {
          if (!(error instanceof McpFileError)) throw error;
          defs.warnings.push(`${error.message}; its MCP servers stay as last synced`);
          freezeMcp(source.id);
          continue;
        }
        for (const problem of parsed.problems) {
          defs.warnings.push(`${problem.message}; that server stays as last synced`);
          claim(problem.server, source.id);
        }
        for (const [name, server] of Object.entries(parsed.servers)) claim(name, source.id, server);
      } else if (entry.kind === "agentHooks")
        for (const { agent } of entry.agents) {
          if (!(HOOK_DEF_AGENTS as readonly string[]).includes(agent)) continue;
          const hookAgent = agent as HookDefAgent;
          try {
            if (entry.text === undefined) throw new HookFileError(`${at} could not be read`);
            defs.hooks[hookAgent][source.id] = parseHookFile(hookAgent, entry.text, at);
          } catch (error) {
            if (!(error instanceof HookFileError)) throw error;
            defs.warnings.push(`${error.message}; its ${agent} hooks stay as last synced`);
            defs.frozenHooks[hookAgent].add(source.id);
          }
        }
    }
  }
  return defs;
}

export const writes = (
  decision: EntryDecision,
): decision is Extract<EntryDecision, { action: "write" | "update" | "re-add" }> =>
  decision.action === "write" || decision.action === "update" || decision.action === "re-add";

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

  ids(prefix: string): string[] {
    return Object.keys(this.records).filter((id) => id.startsWith(prefix));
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

/** The definitions an agent gets: none when it is not chosen. */
export const hookDefinitions = (agent: HookDefAgent, chosen: boolean, defs: Definitions) =>
  chosen ? defs.hooks[agent] : dict<HookEvents>();
