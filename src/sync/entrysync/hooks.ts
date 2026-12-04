// Hooks kept as files the program owns: Claude Code's plugin folder and Grok's hook files.
import {
  decideEntry,
  dict,
  errorMessage,
  listFiles,
  lstat,
  readText,
  replaceIfUnchanged,
  tildify,
} from "../../io/index.ts";
import { rmSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { type Places } from "fleethosts/places";
import {
  claudePluginFiles,
  claudePluginName,
  grokHookFiles,
  type HookDefAgent,
  HookFileError,
} from "../../definitions/index.ts";
import { type AgentKinds } from "../plan.ts";
import { type OwnedEntry, type State } from "../state.ts";
import { type Definitions, hookDefinitions, Ledger, writes } from "./model.ts";

export function syncHookProfile(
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
export function claudePlugin(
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
        ledger.report.errors.push(`${tildify(path)}: ${errorMessage(error)}`);
        continue;
      }
    ledger.settle(prefix + rel, path, decision, { sources: owners });
  }
  if (!dryRun && Object.keys(files).length === 0)
    removeEmptyDirs([join(dir, "hooks"), join(dir, ".claude-plugin"), dir]);
}

/** Grok's hooks: one file per definition, `~/.grok/hooks/<program>-<source>.json`. */
export function grokHooks(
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
      ledger.report.errors.push(`${tildify(path)}: ${errorMessage(error)}`);
    }
  }
}
