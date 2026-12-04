// Entries the program merges into files it shares with the agents and the user: the MCP servers of
// a source's `mcp` file and the hooks of its `agentHooks` files. Each entry the program writes is
// recorded in state.json by id with the hash of its value, and entries.ts decides from that what a
// sync may do with it, so an entry edited by hand is held, never overwritten or pruned.
//
//   mcp/<agent>/<server>                        a server in the agent's MCP config
//   agentHooks/claude-code/<file>               a file of the plugin ~/.claude/skills/<program>
//   agentHooks/codex/<source>/<event>/<n>       the nth group of a definition in Codex's hooks.json
//   agentHooks/grok/<program>-<source>.json      a hooks file of Grok's
//   agentHooks/gemini-cli/<source>/<event>/<n>  the nth group of a definition in Gemini's settings.json
//   agentHooks/cursor/<source>/<event>/<n>      the nth script of a definition in Cursor's hooks.json
//
// Each config file is read once and written at most once per step, under its lock: Gemini CLI's
// settings.json, which holds both its MCP servers and its hooks, is edited once for each. A dry
// run writes nothing, not even a lock folder.
import { mkdtempSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { git, GitError } from "fleethosts/exec";
import { type Places, placePaths } from "fleethosts/places";
import {
  decideEntry,
  dict,
  editConfigFile,
  type EntryDecision,
  type EntryRecord,
  hashValue,
  isRecord,
  type KeyEdit,
  listFiles,
  lockFile,
  lstat,
  readConfigFile,
  readText,
  readTomlTable,
  replaceIfUnchanged,
  sameValue,
  setTomlTable,
  UserError,
  valueAt,
  tildify,
} from "../io/index.ts";
import {
  type FileEntry,
  findFileItems,
  itemName,
  itemPath,
  pathsLister,
  treeLister,
} from "./files.ts";
import {
  claudePluginFiles,
  claudePluginName,
  hookMark,
  codexHooksWith,
  grokHookFiles,
  HOOK_DEF_AGENTS,
  type HookDefAgent,
  type HookEvents,
  HookFileError,
  parseHookFile,
  MCP_AGENTS,
  type McpAgent,
  type McpEntry,
  mcpEntries,
  McpFileError,
  type McpServer,
  parseMcpFile,
} from "../definitions/index.ts";
import { type AgentKinds, isVendored, type McpCell, type Plan, type Source } from "./plan.ts";
import { loadState, type OwnedEntry, type State } from "./state.ts";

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

export interface EntrySyncOptions {
  dryRun?: boolean;
}

/** What the manifest's sources define, first source first. */
interface Definitions {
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

function collect(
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

const writes = (
  decision: EntryDecision,
): decision is Extract<EntryDecision, { action: "write" | "update" | "re-add" }> =>
  decision.action === "write" || decision.action === "update" || decision.action === "re-add";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The records a sync reads, and the ones it will save. */
class Ledger {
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

/** Where a link leads, or why it leads nowhere. */
function realFile(places: Places, file: string): { target: string } | { error: string } {
  if (!lstat(file)?.isSymbolicLink()) return { target: file };
  try {
    return { target: realpathSync(file) };
  } catch {
    return { error: `${tildify(file)} is a link to nothing, so ${places.program} left it alone` };
  }
}

function emptyReport(): EntriesReport {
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

/**
 * Merges each agent's MCP servers and hooks into its config, for the manifest's `agents`. Entries
 * an agent no longer gets (dropped from the manifest, or the agent no longer chosen) are pruned
 * unless edited. Records go to `state.entries`, except in a dry run.
 */
export function syncEntries(
  places: Places,
  kinds: Readonly<Record<string, AgentKinds>>,
  sources: readonly EntrySource[],
  agents: readonly string[],
  state: State,
  { dryRun = false }: EntrySyncOptions = {},
): EntriesReport {
  const report = emptyReport();
  const ledger = new Ledger(state.entries ?? dict(), report);
  const otherMcpEntries = dict(Object.entries(state.otherMcpEntries ?? {}));
  const ownership = [
    ...Object.entries(ledger.records),
    ...Object.values(otherMcpEntries).flatMap((records) => Object.entries(records)),
  ];
  const defs = collect(places, sources, ownership);
  report.shadowed.push(...defs.shadowed);
  report.warnings.push(...defs.warnings);
  const chosen = new Set(agents);

  const mcpAgents = new Set<McpAgent>(
    MCP_AGENTS.filter(
      (agent) => chosen.has(agent) || ownership.some(([id]) => id.startsWith(`mcp/${agent}/`)),
    ),
  );
  for (const agent of mcpAgents) {
    const cell = kinds[agent]?.mcp;
    if (!cell) continue;
    try {
      syncMcp(places, agent, cell, chosen.has(agent), defs, ledger, otherMcpEntries, dryRun);
    } catch (error) {
      report.errors.push(`${tildify(cell.file())}: ${message(error)}`);
    }
  }
  const otherHooks = dict(Object.entries(state.otherHookEntries ?? {}));
  const steps: [HookDefAgent, (active: Ledger) => void][] = [
    [
      "claude-code",
      (active) => claudePlugin(places, kinds, chosen.has("claude-code"), defs, active, dryRun),
    ],
    ["codex", (active) => codexHooks(places, kinds, chosen.has("codex"), defs, active, dryRun)],
    ["grok", (active) => grokHooks(places, kinds, chosen.has("grok"), defs, active, dryRun)],
    [
      "gemini-cli",
      (active) =>
        markedHooks(places, kinds, "gemini-cli", chosen.has("gemini-cli"), defs, active, dryRun),
    ],
    [
      "cursor",
      (active) => markedHooks(places, kinds, "cursor", chosen.has("cursor"), defs, active, dryRun),
    ],
  ];
  for (const [agent, step] of steps)
    try {
      syncHookProfile(places, kinds, agent, ledger, otherHooks, step);
    } catch (error) {
      report.errors.push(`${agent} hooks: ${message(error)}`);
    }

  for (const list of [report.added, report.updated, report.removed, report.adopted, report.review])
    list.sort();
  report.total = Object.keys(ledger.next).length;
  if (!dryRun) {
    if (Object.keys(otherMcpEntries).length > 0) state.otherMcpEntries = otherMcpEntries;
    else delete state.otherMcpEntries;
    if (Object.keys(otherHooks).length > 0) state.otherHookEntries = otherHooks;
    else delete state.otherHookEntries;
    if (report.total > 0) state.entries = ledger.next;
    else delete state.entries;
  }
  return report;
}

function syncHookProfile(
  places: Places,
  kinds: Readonly<Record<string, AgentKinds>>,
  agent: HookDefAgent,
  ledger: Ledger,
  inactive: NonNullable<State["otherHookEntries"]>,
  sync: (active: Ledger) => void,
) {
  const cell = kinds[agent]?.agentHooks;
  const prefix = `agentHooks/${agent}/`;
  const claude = agent === "claude-code" && cell?.style === "plugin" ? kinds[agent] : undefined;
  const dir = claude
    ? join(claude.home(), "skills", claudePluginName(places))
    : cell?.style === "files"
      ? cell.dir()
      : undefined;
  const file = cell?.style === "file" || cell?.style === "entries" ? cell.file() : undefined;
  const active = dict<OwnedEntry>();
  const matches = (id: string, record: OwnedEntry) =>
    record.file === (dir ? join(dir, ...id.slice(prefix.length).split("/")) : file);
  for (const [path, records] of Object.entries(inactive)) {
    const rest = dict(Object.entries(records));
    for (const [id, record] of Object.entries(records)) {
      if (!id.startsWith(prefix) || !matches(id, record)) continue;
      active[id] = record;
      delete rest[id];
    }
    if (Object.keys(rest).length > 0) inactive[path] = rest;
    else delete inactive[path];
  }
  for (const id of ledger.ids(prefix)) {
    const record = ledger.records[id]!;
    if (matches(id, record)) active[id] = record;
    else (inactive[record.file] ??= dict())[id] = record;
    delete ledger.next[id];
  }
  const profile = new Ledger(active, ledger.report);
  try {
    sync(profile);
  } finally {
    Object.assign(ledger.next, profile.next);
  }
}

/** The servers `agent` gets, in its own shape. */
function desiredServers(agent: McpAgent, chosen: boolean, defs: Definitions, warnings: string[]) {
  if (!chosen) return dict<McpEntry>();
  const { entries, skipped } = mcpEntries(agent, defs.servers);
  warnings.push(
    ...skipped.map((problem) => `${defs.owner.get(problem.server)}: ${problem.message}`),
  );
  return entries;
}

function syncMcp(
  places: Places,
  agent: McpAgent,
  cell: McpCell,
  chosen: boolean,
  defs: Definitions,
  ledger: Ledger,
  otherMcpEntries: NonNullable<State["otherMcpEntries"]>,
  dryRun: boolean,
) {
  const preferred = cell.file();
  const alternate = agent === "opencode" ? openCodeSibling(preferred) : undefined;
  const target = alternate === undefined ? undefined : resolvedConfigPath(preferred);
  const aliased =
    alternate !== undefined && target !== undefined && target === resolvedConfigPath(alternate);
  const file =
    aliased && lstat(preferred)?.isSymbolicLink() && !lstat(alternate)?.isSymbolicLink()
      ? alternate
      : preferred;
  const sibling = alternate === undefined ? undefined : openCodeSibling(file);
  const prefix = `mcp/${agent}/`;
  const desired = desiredServers(agent, chosen, defs, ledger.report.warnings);
  const byFile = new Map<string, Record<string, OwnedEntry>>();
  const remember = (id: string, record: OwnedEntry) => {
    let records = byFile.get(record.file);
    if (!records) byFile.set(record.file, (records = dict()));
    records[id] = record;
  };
  for (const records of Object.values(otherMcpEntries))
    for (const [id, record] of Object.entries(records))
      if (id.startsWith(prefix)) remember(id, record);
  for (const id of ledger.ids(prefix)) remember(id, ledger.records[id]!);

  if (sibling && target !== undefined) {
    const records = byFile.get(file) ?? dict<OwnedEntry>();
    const siblingRecords = byFile.get(sibling) ?? dict<OwnedEntry>();
    for (const [id, record] of Object.entries(siblingRecords)) {
      if (aliased || isMissingAlias(record, target)) {
        if (!Object.hasOwn(records, id)) records[id] = { ...record, file, configTarget: target };
        delete siblingRecords[id];
      }
    }
    if (aliased)
      for (const [id, record] of Object.entries(records))
        records[id] = { ...record, configTarget: target };
    byFile.set(file, records);
    byFile.set(sibling, siblingRecords);
  }
  const here = new Ledger(byFile.get(file) ?? dict(), ledger.report);
  const old = new Ledger(sibling ? (byFile.get(sibling) ?? dict()) : dict(), ledger.report);
  // A server whose definition has a mistake, or whose source did not sync, stays as it is.
  const settled = (name: string, at: Ledger) => {
    if (defs.broken.has(name)) return false;
    const source = at.records[prefix + name]?.source;
    return !(source !== undefined && defs.frozenMcp.has(source) && !defs.owner.has(name));
  };
  const namesIn = (at: Ledger) => at.ids(prefix).map((id) => id.slice(prefix.length));
  const oldNames = namesIn(old).filter((name) => settled(name, old));
  const moving = oldNames.filter((name) => Object.hasOwn(desired, name));
  const preview = new Ledger(old.records, emptyReport());
  if (sibling && moving.length > 0) {
    mergeMcp(places, sibling, cell, prefix, moving, dict(), defs, preview, true, false);
    ledger.report.held.push(...preview.report.held);
    ledger.report.errors.push(...preview.report.errors);
  }

  const names = [...new Set([...Object.keys(desired), ...namesIn(here)])].filter(
    (name) => (Object.hasOwn(desired, name) || settled(name, here)) && !preview.next[prefix + name],
  );
  mergeMcp(places, file, cell, prefix, names, desired, defs, here, dryRun, true, target);
  if (sibling) {
    const removable = oldNames.filter(
      (name) => !Object.hasOwn(desired, name) || here.confirmed.has(prefix + name),
    );
    mergeMcp(places, sibling, cell, prefix, removable, dict(), defs, old, dryRun, false);
    byFile.set(sibling, old.next);
  }
  byFile.set(file, here.next);

  for (const id of ledger.ids(prefix)) delete ledger.next[id];
  for (const [path, entries] of byFile) {
    const rest = dict(
      Object.entries(otherMcpEntries[path] ?? {}).filter(([id]) => !id.startsWith(prefix)),
    );
    for (const [id, record] of Object.entries(entries)) {
      if (path === file || (path === sibling && !here.next[id])) ledger.next[id] = record;
      else rest[id] = record;
    }
    if (Object.keys(rest).length > 0) otherMcpEntries[path] = rest;
    else delete otherMcpEntries[path];
  }
}

const openCodeSibling = (file: string) =>
  join(dirname(file), file.endsWith(".jsonc") ? "opencode.json" : "opencode.jsonc");

function resolvedConfigPath(file: string): string | undefined {
  try {
    return realpathSync.native(file);
  } catch {
    return undefined;
  }
}

function isMissingAlias(record: OwnedEntry, target: string): boolean {
  return record.configTarget === target && !lstat(record.file);
}

/** Merges `desired` into `file`, for `names`: the servers wanted there and the ones recorded. */
function mergeMcp(
  places: Places,
  file: string,
  cell: McpCell,
  prefix: string,
  names: readonly string[],
  desired: Record<string, McpEntry>,
  defs: Definitions,
  ledger: Ledger,
  dryRun: boolean,
  create: boolean,
  configTarget?: string,
) {
  if (names.length === 0) return;
  const decide = (name: string, current: unknown) =>
    decideEntry({
      file,
      key: [...cell.key, name].join("."),
      current,
      record: ledger.record(prefix + name, file),
      desired: Object.hasOwn(desired, name) ? desired[name] : undefined,
    });
  const settle = (done: { name: string; decision: EntryDecision }[]) => {
    for (const { name, decision } of done)
      ledger.settle(prefix + name, file, decision, {
        source: defs.owner.get(name),
        ...(configTarget === undefined ? {} : { configTarget }),
      });
  };
  if (!create && !lstat(file)) {
    settle(names.map((name) => ({ name, decision: decide(name, undefined) })));
    return;
  }

  if (cell.format !== "toml") {
    let done: { name: string; decision: EntryDecision }[] = [];
    const result = editConfigFile(
      places,
      file,
      (root) => {
        done = [];
        const edits: KeyEdit[] = [];
        const table = valueAt(root, cell.key);
        for (const name of names) {
          const current = isRecord(table) && Object.hasOwn(table, name) ? table[name] : undefined;
          const decision = decide(name, current);
          done.push({ name, decision });
          if (writes(decision)) edits.push({ path: [...cell.key, name], value: decision.value });
          else if (decision.action === "prune") edits.push({ path: [...cell.key, name] });
        }
        return edits;
      },
      { format: cell.format, create, dryRun },
    );
    if (result.error) ledger.report.errors.push(result.error);
    else if (result.skipped) ledger.skip(file, result.skipped);
    else settle(done);
    return;
  }

  // TOML: the text read once, every entry folded into it, written once.
  const real = realFile(places, file);
  if ("error" in real) {
    ledger.report.errors.push(real.error);
    return;
  }
  const { target } = real;
  const release = dryRun ? undefined : lockFile(target);
  if (!dryRun && !release) {
    ledger.skip(
      file,
      `${tildify(target)} is locked by another program (${tildify(`${target}.lock`)}); ${places.program} will try again on the next sync`,
    );
    return;
  }
  try {
    const snapshot = readText(target);
    const table = cell.key[0]!;
    try {
      readTomlTable(snapshot ?? "", table, "");
    } catch (error) {
      ledger.report.errors.push(`${tildify(file)} is not valid TOML: ${message(error)}`);
      return;
    }
    let text = snapshot ?? "";
    const done: { name: string; decision: EntryDecision }[] = [];
    for (const name of names) {
      const decision = decide(name, readTomlTable(snapshot ?? "", table, name));
      if (writes(decision) || decision.action === "prune") {
        const edited = setTomlTable(
          places,
          text,
          table,
          name,
          writes(decision) ? decision.value : undefined,
        );
        if ("refused" in edited) {
          ledger.report.errors.push(
            `${tildify(file)}: ${prefix}${name} was left as it is: ${edited.refused}`,
          );
          continue;
        }
        text = edited.text;
      }
      done.push({ name, decision });
    }
    if (text !== (snapshot ?? "") && !dryRun) {
      const mode = snapshot === undefined ? 0o600 : statSync(target).mode & 0o7777;
      if (!replaceIfUnchanged(places, target, snapshot, text, mode)) {
        ledger.skip(
          file,
          `${tildify(file)} changed while ${places.program} was editing it, so nothing was written; ${places.program} will try again on the next sync`,
        );
        return;
      }
    }
    settle(done);
  } finally {
    release?.();
  }
}

/** The definitions an agent gets: none when it is not chosen. */
const hookDefinitions = (agent: HookDefAgent, chosen: boolean, defs: Definitions) =>
  chosen ? defs.hooks[agent] : dict<HookEvents>();

/** Removes the folders, deepest first, that are empty. */
function removeEmptyDirs(dirs: readonly string[]) {
  for (const dir of dirs)
    try {
      rmdirSync(dir);
    } catch {
      // Not empty, or already gone.
    }
}

const PLUGIN_MANIFEST = ".claude-plugin/plugin.json";

/**
 * Claude Code's hooks: the plugin folder `~/.claude/skills/<program>`, which Claude Code loads
 * as `<program>@skills-dir`. Never settings.json, whose hooks Grok also runs. The folder goes when no
 * definition is left.
 */
function claudePlugin(
  places: Places,
  kinds: Readonly<Record<string, AgentKinds>>,
  chosen: boolean,
  defs: Definitions,
  ledger: Ledger,
  dryRun: boolean,
) {
  // A host that names no Claude Code has no plugin folder to keep.
  const claude = kinds["claude-code"];
  if (claude?.agentHooks?.style !== "plugin") return;
  const dir = join(claude.home(), "skills", claudePluginName(places));
  const prefix = "agentHooks/claude-code/";
  const recorded = ledger.ids(prefix);
  // The plugin is one folder for every source: when one of its sources did not sync, it stays.
  if (
    recorded.some((id) =>
      ledger.records[id]!.sources?.some((source) => defs.frozenHooks["claude-code"].has(source)),
    )
  )
    return;
  const definitions = hookDefinitions("claude-code", chosen, defs);
  const files = claudePluginFiles(places, definitions);
  const sources = Object.keys(definitions).sort();
  const rels = [
    ...new Set([...Object.keys(files), ...recorded.map((id) => id.slice(prefix.length))]),
  ].sort();
  if (rels.length === 0) return;
  const stat = lstat(dir);
  if (stat && !stat.isDirectory()) {
    ledger.report.errors.push(
      `${tildify(dir)} is not a folder ${places.program} made, so Claude Code's hooks were not synced; move it away`,
    );
    return;
  }
  // A folder of that name holding a file the program never wrote, such as a skill's SKILL.md, is
  // someone else's.
  const strangers = stat ? listFiles(places, dir).filter((rel) => !rels.includes(rel)) : [];
  const managed = recorded.some((id) =>
    ledger.record(id, join(dir, ...id.slice(prefix.length).split("/"))),
  );
  if (strangers.length > 0 && !managed) {
    ledger.report.warnings.push(
      `${tildify(dir)} holds ${strangers.join(", ")}, which ${places.program} did not write, so Claude Code's hooks were not synced; move it away`,
    );
    return;
  }
  const planned = rels.map((rel) => {
    const path = join(dir, ...rel.split("/"));
    const snapshot = readText(path);
    const decision = decideEntry({
      file: path,
      key: rel,
      current: snapshot,
      record: ledger.record(prefix + rel, path),
      desired: Object.hasOwn(files, rel) ? files[rel] : undefined,
    });
    return { rel, path, snapshot, decision };
  });
  // While a hooks file edited by hand stays, so does the manifest that makes Claude Code load it.
  if (planned.some(({ decision }) => decision.action === "hold"))
    for (const plan of planned)
      if (plan.rel === PLUGIN_MANIFEST && plan.decision.action === "prune")
        plan.decision = { action: "keep", record: ledger.record(prefix + plan.rel, plan.path)! };
  // A folder of that name that the program did not make is someone else's plugin or skill.
  if (planned.some(({ decision }) => decision.action === "foreign")) {
    for (const { rel, path, decision } of planned)
      if (decision.action === "foreign") ledger.settle(prefix + rel, path, decision, {});
    ledger.report.warnings.push(
      `${tildify(dir)} holds files ${places.program} did not write, so Claude Code's hooks were not synced; move it away`,
    );
    return;
  }
  if (Object.keys(files).length === 0) planned.reverse();
  let cleanupBlocked = false;
  for (const { rel, path, snapshot, decision } of planned) {
    if (cleanupBlocked && rel === PLUGIN_MANIFEST && decision.action === "prune") continue;
    const owners =
      decision.action === "keep" && !Object.hasOwn(files, rel)
        ? ledger.records[prefix + rel]!.sources
        : sources;
    if (!dryRun)
      try {
        if (writes(decision) || decision.action === "prune") {
          const saved = writes(decision)
            ? replaceIfUnchanged(places, path, snapshot, decision.value as string, 0o644)
            : readText(path) === snapshot;
          if (!saved) {
            cleanupBlocked = true;
            ledger.skip(
              path,
              `${tildify(path)} changed while ${places.program} was writing it; ${places.program} will try again on the next sync`,
            );
            continue;
          }
          if (decision.action === "prune") rmSync(path, { force: true });
        }
      } catch (error) {
        cleanupBlocked = true;
        ledger.report.errors.push(`${tildify(path)}: ${message(error)}`);
        continue;
      }
    ledger.settle(prefix + rel, path, decision, { sources: owners });
  }
  if (!dryRun && Object.keys(files).length === 0)
    removeEmptyDirs([join(dir, "hooks"), join(dir, ".claude-plugin"), dir]);
}

/** The groups each owner has under each event, in file order. */
function ownedGroups(places: Places, root: Record<string, unknown> | undefined) {
  const owned = new Map<string, { index: number; group: unknown }[]>();
  const hooks = root?.hooks;
  if (!isRecord(hooks)) return owned;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const [index, group] of groups.entries()) {
      const owner = isRecord(group) ? group[hookMark(places)] : undefined;
      if (typeof owner !== "string" || owner === "") continue;
      const key = `${owner}/${event}`;
      if (!owned.has(key)) owned.set(key, []);
      owned.get(key)!.push({ index, group });
    }
  }
  return owned;
}

function matchCodexGroups(
  existing: { index: number; group: unknown }[],
  records: (OwnedEntry | undefined)[],
) {
  const matches = new Map<number, number>();
  const used = new Set<number>();
  const assign = (index: number, ordinal: number) => {
    matches.set(index, ordinal);
    used.add(ordinal);
  };
  const hashes = existing.map(({ group }) => hashValue(group));
  for (const [ordinal, { index }] of existing.entries()) {
    if (records[ordinal]?.hash === hashes[ordinal]) assign(index, ordinal);
  }
  const byHash = new Map<string, number[]>();
  for (const [ordinal, record] of records.entries()) {
    if (!record || used.has(ordinal)) continue;
    if (!byHash.has(record.hash)) byHash.set(record.hash, []);
    byHash.get(record.hash)!.push(ordinal);
  }
  for (const [position, { index }] of existing.entries()) {
    if (matches.has(index)) continue;
    const ordinal = byHash.get(hashes[position]!)?.shift();
    if (ordinal !== undefined) assign(index, ordinal);
  }
  const indicesByHash = new Map<string, number[]>();
  for (const [position, { index }] of existing.entries()) {
    if (!matches.has(index)) continue;
    const hash = hashes[position]!;
    if (!indicesByHash.has(hash)) indicesByHash.set(hash, []);
    indicesByHash.get(hash)!.push(index);
  }
  for (const indices of indicesByHash.values()) {
    if (indices.length < 2) continue;
    const ordinals = indices
      .map((index) => matches.get(index)!)
      .sort((left, right) => left - right);
    for (const [position, index] of indices.entries()) matches.set(index, ordinals[position]!);
  }
  let vacant = 0;
  for (const [ordinal, { index }] of existing.entries()) {
    if (matches.has(index)) continue;
    while (used.has(vacant)) vacant++;
    assign(index, used.has(ordinal) ? vacant : ordinal);
  }
  return matches;
}

/**
 * Codex's hooks: matcher groups in `$CODEX_HOME/hooks.json`, each marked with its definition's
 * name (definitions/hooks.ts). Codex keys each hook's approval by its place in the file, so no group moves;
 * a group written new or changed waits for approval in /hooks.
 */
function codexHooks(
  places: Places,
  kinds: Readonly<Record<string, AgentKinds>>,
  chosen: boolean,
  defs: Definitions,
  ledger: Ledger,
  dryRun: boolean,
) {
  const cell = kinds.codex?.agentHooks;
  if (cell?.style !== "file") return;
  const file = cell.file();
  const prefix = "agentHooks/codex/";
  const definitions = hookDefinitions("codex", chosen, defs);
  const frozen = defs.frozenHooks.codex;
  if (Object.keys(definitions).length === 0 && ledger.ids(prefix).length === 0) return;
  let done: { id: string; decision: EntryDecision; source: string }[] = [];
  let refused: string | undefined;
  const result = editConfigFile(
    places,
    file,
    (root) => {
      done = [];
      const owned = ownedGroups(places, root);
      const recorded = new Map<string, number>();
      for (const id of ledger.ids(prefix)) {
        const [name, event, nth] = id.slice(prefix.length).split("/");
        const key = `${name}/${event}`;
        recorded.set(key, Math.max(recorded.get(key) ?? 0, Number(nth) + 1));
      }
      const keys = new Set([...owned.keys(), ...recorded.keys()]);
      for (const [name, events] of Object.entries(definitions))
        for (const event of Object.keys(events)) keys.add(`${name}/${event}`);
      const desired = dict<HookEvents>();
      const ordinals = new Map<string, Map<number, number>>();
      for (const key of [...keys].sort()) {
        const [name, event] = key.split("/") as [string, string];
        const existing = owned.get(key) ?? [];
        const count = recorded.get(key) ?? 0;
        const records = Array.from({ length: count }, (_, ordinal) =>
          ledger.record(`${prefix}${key}/${ordinal}`, file),
        );
        const matches = matchCodexGroups(existing, records);
        if (!ordinals.has(event)) ordinals.set(event, new Map());
        const slots = ordinals.get(event)!;
        const have: unknown[] = [];
        for (const { index, group } of existing) {
          const ordinal = matches.get(index)!;
          slots.set(index, ordinal);
          have[ordinal] = group;
        }
        // A definition whose source did not sync keeps its groups as they are.
        if (frozen.has(name) && !Object.hasOwn(definitions, name)) {
          if (have.length > 0) (desired[name] ??= dict())[event] = have as never;
          continue;
        }
        const want = (definitions[name]?.[event] ?? []).map((group) => ({
          [hookMark(places)]: name,
          ...group,
        }));
        const list: unknown[] = [];
        for (let nth = 0; nth < Math.max(want.length, have.length, count); nth++) {
          const id = `${prefix}${name}/${event}/${nth}`;
          const decision = decideEntry({
            file,
            key: `hooks.${event}`,
            current: have[nth],
            record: records[nth],
            desired: want[nth],
          });
          done.push({ id, decision, source: name });
          if (writes(decision)) list[nth] = decision.value;
          else if (decision.action === "keep" || decision.action === "adopt") list[nth] = want[nth];
          // Edited, or marked as this definition's without a record: it stays as it is.
          else if (decision.action === "hold" || decision.action === "foreign")
            list[nth] = have[nth];
        }
        if (list.length > 0) (desired[name] ??= dict())[event] = list as never;
      }
      let next;
      try {
        next = codexHooksWith(places, root, desired, ordinals);
      } catch (error) {
        if (!(error instanceof HookFileError)) throw error;
        refused = `${tildify(file)}: ${error.message}`;
        return [];
      }
      if (!next.changed) return [];
      const before = isRecord(root?.hooks) ? root.hooks : {};
      const after = isRecord(next.file.hooks) ? next.file.hooks : {};
      const edits: KeyEdit[] = [];
      for (const event of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const old = Object.hasOwn(before, event) ? before[event] : undefined;
        let value = Object.hasOwn(after, event) ? after[event] : undefined;
        // A group that reads the same keeps its text, whatever order its keys were written in.
        if (Array.isArray(value) && Array.isArray(old))
          value = value.map((group, index) => (sameValue(group, old[index]) ? old[index] : group));
        if (!sameValue(value, old)) edits.push({ path: ["hooks", event], value });
      }
      return edits;
    },
    { format: "json", create: true, dryRun },
  );
  if (refused) ledger.report.errors.push(refused);
  else if (result.error) ledger.report.errors.push(result.error);
  else if (result.skipped) ledger.skip(file, result.skipped);
  else
    for (const { id, decision, source } of done) {
      ledger.settle(id, file, decision, { source });
      if (writes(decision)) ledger.report.review.push(id);
    }
}

/** What a sync does to one event's list: items replaced by index, removed, and added at the end. */
interface ListPlan {
  replace: Map<number, unknown>;
  remove: number[];
  add: { before: number; value: unknown }[];
}

/** The key that keeps a marked hook's slot, `<program>Slot`. */
const hookSlot = (places: Places) => `${places.program}Slot`;

function hookSlots(
  places: Places,
  list: readonly unknown[],
  indices: readonly number[],
  records: readonly (OwnedEntry | undefined)[],
) {
  const slots = new Map<number, number>();
  const legacy: number[] = [];
  for (const index of indices) {
    const item = list[index];
    const slot = isRecord(item) ? item[hookSlot(places)] : undefined;
    if (typeof slot === "number" && Number.isSafeInteger(slot) && slot >= 0) {
      if (slots.has(slot)) return undefined;
      slots.set(slot, index);
    } else legacy.push(index);
  }
  const unmatched = legacy.filter((index) => {
    const hash = hashValue(list[index]);
    const slot = records.findIndex((record, slot) => record?.hash === hash && !slots.has(slot));
    if (slot < 0) return true;
    slots.set(slot, index);
    return false;
  });
  const remaining = records.flatMap((record, slot) => (record && !slots.has(slot) ? [slot] : []));
  if (unmatched.length > 0 && remaining.length > 0 && remaining.length !== unmatched.length)
    return undefined;
  let free = 0;
  unmatched.forEach((index, ordinal) => {
    while (slots.has(free)) free++;
    slots.set(remaining[ordinal] ?? free, index);
  });
  return slots;
}

/**
 * Hooks the program merges into a JSON file the agent shares with the user: Gemini CLI's matcher
 * groups in ~/.gemini/settings.json and Cursor's scripts in ~/.cursor/hooks.json. Each item it
 * writes under `hooks.<event>` carries `"<program>": "<source>"` and is added, changed or removed alone;
 * every other item, and every other byte of the file, stays as it was.
 */
function markedHooks(
  places: Places,
  kinds: Readonly<Record<string, AgentKinds>>,
  agent: "gemini-cli" | "cursor",
  chosen: boolean,
  defs: Definitions,
  ledger: Ledger,
  dryRun: boolean,
) {
  const cell = kinds[agent]?.agentHooks;
  if (cell?.style !== "entries") return;
  const file = cell.file();
  const prefix = `agentHooks/${agent}/`;
  const definitions = hookDefinitions(agent, chosen, defs);
  const frozen = defs.frozenHooks[agent];
  if (Object.keys(definitions).length === 0 && ledger.ids(prefix).length === 0) return;
  let done: { id: string; decision: EntryDecision; source: string }[] = [];
  let refused: string | undefined;
  const result = editConfigFile(
    places,
    file,
    (root) => {
      done = [];
      const hooks = root?.hooks;
      if (hooks !== undefined && !isRecord(hooks)) {
        refused = `${tildify(file)} has "hooks" that isn't an object, so ${agent}'s hooks were not synced`;
        return [];
      }
      const lists = dict<unknown[]>();
      const owned = new Map<string, number[]>();
      for (const [event, items] of Object.entries(hooks ?? {})) {
        // Gemini CLI keeps settings such as `enabled` beside the events.
        if (!Array.isArray(items)) continue;
        lists[event] = items;
        items.forEach((item, index) => {
          const owner = isRecord(item) ? item[hookMark(places)] : undefined;
          if (typeof owner !== "string" || owner === "") return;
          const key = `${owner}/${event}`;
          owned.set(key, [...(owned.get(key) ?? []), index]);
        });
      }
      const recorded = new Map<string, number>();
      for (const id of ledger.ids(prefix)) {
        const rest = id.slice(prefix.length);
        const cut = rest.lastIndexOf("/");
        const key = rest.slice(0, cut);
        recorded.set(key, Math.max(recorded.get(key) ?? 0, Number(rest.slice(cut + 1)) + 1));
      }
      const keys = new Set([...owned.keys(), ...recorded.keys()]);
      for (const [name, events] of Object.entries(definitions))
        for (const event of Object.keys(events)) keys.add(`${name}/${event}`);
      const plans = new Map<string, ListPlan>();
      for (const key of [...keys].sort()) {
        const cut = key.lastIndexOf("/");
        const [name, event] = [key.slice(0, cut), key.slice(cut + 1)];
        // A definition whose source did not sync keeps its items, and their records, as they are.
        if (frozen.has(name) && !Object.hasOwn(definitions, name)) continue;
        if (hooks && Object.hasOwn(hooks, event) && !Object.hasOwn(lists, event)) {
          ledger.report.errors.push(
            `${tildify(file)} has "hooks.${event}" that isn't a list, so ${name}'s ${agent} hooks for it were not synced`,
          );
          continue;
        }
        const list = lists[event] ?? [];
        const have = owned.get(key) ?? [];
        const want = (definitions[name]?.[event] ?? []).map((item) => ({
          [hookMark(places)]: name,
          ...item,
        }));
        const entryId = (slot: number) => `${prefix}${key}/${slot}`;
        const records = Array.from({ length: recorded.get(key) ?? 0 }, (_, slot) =>
          ledger.record(entryId(slot), file),
        );
        const slots = hookSlots(places, list, have, records);
        if (!slots) {
          for (const [slot, record] of records.entries())
            if (record) ledger.report.held.push({ id: entryId(slot), file });
          ledger.report.warnings.push(
            `${tildify(file)}: could not identify ${name}'s ${event} hook slots; left them unchanged`,
          );
          continue;
        }
        const plan: ListPlan = plans.get(event) ?? { replace: new Map(), remove: [], add: [] };
        plans.set(event, plan);
        const order = [
          ...new Set([...Array(Math.max(want.length, records.length)).keys(), ...slots.keys()]),
        ].sort((left, right) => left - right);
        for (const nth of order) {
          const id = entryId(nth);
          const index = slots.get(nth);
          const current = index === undefined ? undefined : list[index];
          const desired = want[nth];
          const decision = decideEntry({
            file,
            key: `hooks.${event}`,
            current,
            record: records[nth],
            desired:
              desired &&
              (!records[nth] && sameValue(current, desired)
                ? desired
                : { ...desired, [hookSlot(places)]: nth }),
          });
          done.push({ id, decision, source: name });
          if (writes(decision))
            if (index === undefined) {
              const nextSlot = order.find((slot) => slot > nth && slots.has(slot));
              plan.add.push({
                before: nextSlot === undefined ? list.length : slots.get(nextSlot)!,
                value: decision.value,
              });
            } else plan.replace.set(index, decision.value);
          else if (decision.action === "prune" && index !== undefined) plan.remove.push(index);
        }
      }
      const edits: KeyEdit[] = [];
      for (const [event, { replace, remove, add }] of [...plans].sort(([a], [b]) =>
        a < b ? -1 : 1,
      )) {
        const path = ["hooks", event];
        const length = lists[event]?.length ?? 0;
        // An event the program empties goes.
        if (length > 0 && remove.length === length && add.length === 0) {
          edits.push({ path });
          continue;
        }
        for (const [item, value] of replace) edits.push({ path, item, value });
        for (const item of remove.sort((a, b) => b - a)) edits.push({ path, item });
        add
          .sort((left, right) => left.before - right.before)
          .forEach(({ before, value }, index) => {
            const item = before - remove.filter((removed) => removed < before).length + index;
            edits.push({ path, item, value, insert: true });
          });
      }
      if (root === undefined && edits.length > 0)
        for (const [key, value] of Object.entries(cell.seed ?? {}))
          edits.unshift({ path: [key], value });
      return edits;
    },
    { format: cell.format, create: true, dryRun },
  );
  if (refused) ledger.report.errors.push(refused);
  else if (result.error) ledger.report.errors.push(result.error);
  else if (result.skipped) ledger.skip(file, result.skipped);
  else for (const { id, decision, source } of done) ledger.settle(id, file, decision, { source });
}

/** Grok's hooks: one file per definition, `~/.grok/hooks/<program>-<source>.json`. */
function grokHooks(
  places: Places,
  kinds: Readonly<Record<string, AgentKinds>>,
  chosen: boolean,
  defs: Definitions,
  ledger: Ledger,
  dryRun: boolean,
) {
  const cell = kinds.grok?.agentHooks;
  if (cell?.style !== "files") return;
  const dir = cell.dir();
  const prefix = "agentHooks/grok/";
  const definitions = hookDefinitions("grok", chosen, defs);
  const files = new Map<string, { source: string; text: string }>();
  for (const [name, events] of Object.entries(definitions))
    try {
      for (const [file, text] of Object.entries(grokHookFiles(places, { [name]: events })))
        files.set(file, { source: name, text });
    } catch (error) {
      if (!(error instanceof HookFileError)) throw error;
      ledger.report.warnings.push(`${error.message}; its grok hooks stay as last synced`);
      defs.frozenHooks.grok.add(name);
    }
  const names = new Set([
    ...files.keys(),
    ...ledger.ids(prefix).map((id) => id.slice(prefix.length)),
  ]);
  for (const name of [...names].sort()) {
    const id = prefix + name;
    const path = join(dir, name);
    const source = files.get(name)?.source ?? ledger.records[id]?.source;
    if (!files.has(name) && source !== undefined && defs.frozenHooks.grok.has(source)) continue;
    try {
      const current = readText(path);
      const decision = decideEntry({
        file: path,
        key: name,
        current,
        record: ledger.record(id, path),
        desired: files.get(name)?.text,
      });
      if (!dryRun) {
        if (writes(decision)) {
          if (!replaceIfUnchanged(places, path, current, decision.value as string, 0o644)) {
            ledger.skip(
              path,
              `${tildify(path)} changed while ${places.program} was writing it; ${places.program} will try again on the next sync`,
            );
            continue;
          }
        } else if (decision.action === "prune") rmSync(path, { force: true });
      }
      ledger.settle(id, path, decision, source === undefined ? {} : { source });
    } catch (error) {
      ledger.report.errors.push(`${tildify(path)}: ${message(error)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// `diff mcp/<agent>/<server>`

/** Whether `id` names an MCP entry, `mcp/<agent>/<server>`. */
export function isMcpEntryId(id: string): boolean {
  const [kind, agent, name, ...rest] = id.split("/");
  return kind === "mcp" && rest.length === 0 && !!name && MCP_AGENTS.includes(agent as McpAgent);
}

/** The `mcp` definition files of the manifest's sources, as the store and folders hold them now. */
function offlineSources(places: Places, sources: readonly Source[], state: State): EntrySource[] {
  return sources.map((source) => {
    const files: FileEntry[] = [];
    const add = (path: string, file: string) =>
      files.push({ kind: "mcp", path, file, agents: [{ agent: "*" }], text: readText(file) });
    if (isVendored(source)) {
      const records = state.sources[source.id]?.files?.mcp;
      const selected = Object.keys(records?.items ?? {})
        .filter((name) => !records?.selected || records.selected[name]?.includes("*"))
        .map(itemPath);
      for (const path of findFileItems(source, "mcp", pathsLister(selected), []).keys())
        add(
          path,
          join(
            placePaths(places).store(source.id),
            "mcp",
            "live",
            itemName(path),
            posix.basename(path),
          ),
        );
    } else {
      const root = source.kind === "clone" ? source.path : source.local;
      if (lstat(root)?.isDirectory()) {
        const follow = source.kind === "local" || source.followLinks;
        for (const path of findFileItems(
          source,
          "mcp",
          treeLister(root, { inPlace: true, followLinks: follow }),
          [],
        ).keys())
          add(path, join(root, ...path.split("/")));
      }
    }
    return { id: source.id, files };
  });
}

/** JSON as `diff` shows it; TOML's big integers as their digits. */
const shown = (value: unknown) =>
  value === undefined
    ? ""
    : `${JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? item.toString() : item), 2)}\n`;

/**
 * `diff mcp/<agent>/<server>`: the entry in the agent's config (`local`) against what the
 * manifest gives it (`manifest`), from what the last sync fetched. Empty when they are the same.
 */
export async function diffEntry(
  places: Places,
  kinds: Readonly<Record<string, AgentKinds>>,
  plan: () => Promise<Plan>,
  id: string,
): Promise<string> {
  const [, agent, name] = id.split("/") as [string, McpAgent, string];
  const cell = kinds[agent]?.mcp;
  if (!cell) throw new UserError(`${places.program} writes no MCP servers for ${agent}`);
  const loaded = await plan();
  const state = loadState(places);
  const defs = collect(
    places,
    offlineSources(places, loaded.root.sources, state),
    Object.entries(state.entries ?? {}),
  );
  const desired = mcpEntries(agent, defs.servers).entries[name];
  // The file the entry was written to, which stays its file until a sync moves it.
  const currentFile = cell.file();
  const sibling = agent === "opencode" ? openCodeSibling(currentFile) : undefined;
  const record = state.entries?.[id];
  const target = sibling === undefined ? undefined : resolvedConfigPath(currentFile);
  const file =
    record &&
    record.file === sibling &&
    !state.otherMcpEntries?.[currentFile]?.[id] &&
    (target === undefined || !isMissingAlias(record, target))
      ? record.file
      : currentFile;
  let current: unknown;
  if (cell.format === "toml") {
    const text = readText(file);
    current = text === undefined ? undefined : readTomlTable(text, cell.key[0]!, name);
  } else {
    const read = readConfigFile(file, cell.format);
    if (read.error) throw new UserError(read.error);
    const table = valueAt(read.root, cell.key);
    current = isRecord(table) && Object.hasOwn(table, name) ? table[name] : undefined;
  }
  if (current === undefined && desired === undefined)
    throw new UserError(`${id}: neither ${tildify(file)} nor the manifest has it`);
  if (sameValue(current, desired)) return "";
  const scratch = mkdtempSync(join(tmpdir(), `${places.program}-diff-`));
  try {
    writeFileSync(join(scratch, "local"), shown(current));
    writeFileSync(join(scratch, "manifest"), shown(desired));
    const args = [
      "diff",
      "--no-index",
      "--no-color",
      `--src-prefix=local/`,
      `--dst-prefix=manifest/`,
      "--",
      "local",
      "manifest",
    ];
    const result = await git(args, { cwd: scratch, allowFail: true });
    if (result.code !== 0 && result.code !== 1) throw new GitError(args, result);
    return result.stdout
      .replaceAll("local/local", `local/${id}`)
      .replaceAll("manifest/manifest", `manifest/${id}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
