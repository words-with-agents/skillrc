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
import { type Places } from "fleethosts/places";
import { dict, errorMessage, tildify } from "../io/index.ts";
import { MCP_AGENTS, type HookDefAgent, type McpAgent } from "../definitions/index.ts";
import { type AgentKinds } from "./plan.ts";
import { type State } from "./state.ts";
import { codexHooks } from "./entrysync/codexhooks.ts";
import { claudePlugin, grokHooks, syncHookProfile } from "./entrysync/hooks.ts";
import { markedHooks } from "./entrysync/markedhooks.ts";
import { syncMcp } from "./entrysync/mcp.ts";
import {
  collect,
  emptyReport,
  type EntriesReport,
  type EntrySource,
  Ledger,
} from "./entrysync/model.ts";

export { diffEntry, isMcpEntryId } from "./entrysync/mcp.ts";

export interface EntrySyncOptions {
  dryRun?: boolean;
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
      report.errors.push(`${tildify(cell.file())}: ${errorMessage(error)}`);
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
      report.errors.push(`${agent} hooks: ${errorMessage(error)}`);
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
