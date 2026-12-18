// Hooks kept as files the program owns: Claude Code's plugin folder and Grok's hook files.
import { rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Places } from "fleethosts/places";
import type { HookFormatId } from "whohosts/hooks";
import {
  decideEntry,
  dict,
  type EntryDecision,
  errorMessage,
  listFiles,
  lstat,
  readText,
  replaceIfUnchanged,
  tildify,
} from "../../io/index.ts";
import {
  claudePluginFiles,
  claudePluginName,
  grokHookFiles,
  type HookEvents,
  HookFileError,
} from "../../definitions/index.ts";
import { type AgentKinds } from "../plan.ts";
import { type OwnedEntry, type State } from "../state.ts";
import {
  changedWhileWriting,
  type Definitions,
  type HookCtx,
  hookDefinitions,
  Ledger,
  textValue,
  writes,
} from "./model.ts";

const PLUGIN_PREFIX = "agentHooks/claude-code/";
const PLUGIN_MANIFEST = ".claude-plugin/plugin.json";

/** The plugin folder `~/.claude/skills/<program>`, when the host names Claude Code and a plugin. */
function pluginDir(places: Places, kinds: Readonly<Record<string, AgentKinds>>) {
  const claude = kinds["claude-code"];
  return claude?.agentHooks?.style === "plugin"
    ? join(claude.home(), "skills", claudePluginName(places))
    : undefined;
}

/**
 * Splits the records of `agent`'s hooks by the file they are for: the ones for the file the host
 * names now go to `sync`, and the rest wait in `inactive` under their own file.
 */
export function syncHookProfile(
  ctx: HookCtx,
  agent: HookFormatId,
  ledger: Ledger,
  inactive: NonNullable<State["otherHookEntries"]>,
  sync: (active: Ledger) => void,
) {
  const cell = ctx.kinds[agent]?.agentHooks;
  const prefix = `agentHooks/${agent}/`;
  const dir =
    (agent === "claude-code" ? pluginDir(ctx.places, ctx.kinds) : undefined) ??
    (cell?.style === "files" ? cell.dir() : undefined);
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
  for (const [id, record] of ledger.owned(prefix)) {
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

interface PlannedFile {
  rel: string;
  path: string;
  snapshot: string | undefined;
  record: OwnedEntry | undefined;
  decision: EntryDecision;
}

/** Whether the folder is the program's to write; says why when it is not. */
function pluginFolderOk(places: Places, ledger: Ledger, dir: string, rels: readonly string[]) {
  const stat = lstat(dir);
  if (stat && !stat.isDirectory()) {
    ledger.report.errors.push(
      `${tildify(dir)} is not a folder ${places.program} made, so Claude Code's hooks were not synced; move it away`,
    );
    return false;
  }
  // A folder of that name holding a file the program never wrote, such as a skill's SKILL.md, is
  // someone else's.
  const strangers = stat ? listFiles(places, dir).filter((rel) => !rels.includes(rel)) : [];
  const managed = ledger
    .owned(PLUGIN_PREFIX)
    .some(([id]) => ledger.record(id, join(dir, ...id.slice(PLUGIN_PREFIX.length).split("/"))));
  if (strangers.length > 0 && !managed) {
    ledger.report.warnings.push(
      `${tildify(dir)} holds ${strangers.join(", ")}, which ${places.program} did not write, so Claude Code's hooks were not synced; move it away`,
    );
    return false;
  }
  return true;
}

/** Writes or removes one file of the plugin; false when it changed since it was read. */
function commitPluginFile(places: Places, { path, snapshot, decision }: PlannedFile): boolean {
  if (writes(decision))
    return replaceIfUnchanged(places, path, snapshot, textValue(decision), 0o644);
  if (decision.action !== "prune") return true;
  if (readText(path) !== snapshot) return false;
  rmSync(path, { force: true });
  return true;
}

/**
 * Claude Code's hooks: the plugin folder `~/.claude/skills/<program>`, which Claude Code loads
 * as `<program>@skills-dir`. Never settings.json, whose hooks Grok also runs. The folder goes when no
 * definition is left.
 */
export function claudePlugin(ctx: HookCtx, ledger: Ledger) {
  const { places, dryRun } = ctx;
  // A host that names no Claude Code has no plugin folder to keep.
  const dir = pluginDir(places, ctx.kinds);
  if (dir === undefined) return;
  const recorded = ledger.owned(PLUGIN_PREFIX);
  // The plugin is one folder for every source: when one of its sources did not sync, it stays.
  if (
    recorded.some(([, record]) =>
      record.sources?.some((source) => ctx.defs.frozenHooks["claude-code"].has(source)),
    )
  )
    return;
  const definitions = hookDefinitions(ctx, "claude-code");
  const files = claudePluginFiles(places, definitions);
  const sources = Object.keys(definitions).sort();
  const rels = [
    ...new Set([...Object.keys(files), ...recorded.map(([id]) => id.slice(PLUGIN_PREFIX.length))]),
  ].sort();
  if (rels.length === 0 || !pluginFolderOk(places, ledger, dir, rels)) return;
  const planned = rels.map((rel): PlannedFile => {
    const path = join(dir, ...rel.split("/"));
    const snapshot = readText(path);
    const record = ledger.record(PLUGIN_PREFIX + rel, path);
    const decision = decideEntry({
      file: path,
      key: rel,
      current: snapshot,
      record,
      desired: Object.hasOwn(files, rel) ? files[rel] : undefined,
    });
    return { rel, path, snapshot, record, decision };
  });
  // While a hooks file edited by hand stays, so does the manifest that makes Claude Code load it.
  if (planned.some(({ decision }) => decision.action === "hold"))
    for (const file of planned)
      if (file.rel === PLUGIN_MANIFEST && file.decision.action === "prune" && file.record)
        file.decision = { action: "keep", record: file.record };
  // A folder of that name that the program did not make is someone else's plugin or skill.
  if (planned.some(({ decision }) => decision.action === "foreign")) {
    for (const { rel, path, decision } of planned)
      if (decision.action === "foreign") ledger.settle(PLUGIN_PREFIX + rel, path, decision, {});
    ledger.report.warnings.push(
      `${tildify(dir)} holds files ${places.program} did not write, so Claude Code's hooks were not synced; move it away`,
    );
    return;
  }
  const empty = Object.keys(files).length === 0;
  if (empty) planned.reverse();
  let cleanupBlocked = false;
  for (const file of planned) {
    const { rel, path, record, decision } = file;
    if (cleanupBlocked && rel === PLUGIN_MANIFEST && decision.action === "prune") continue;
    if (!dryRun)
      try {
        if (!commitPluginFile(places, file)) {
          cleanupBlocked = true;
          ledger.skip(path, changedWhileWriting(places, path));
          continue;
        }
      } catch (error) {
        cleanupBlocked = true;
        ledger.report.errors.push(`${tildify(path)}: ${errorMessage(error)}`);
        continue;
      }
    const kept = decision.action === "keep" && !Object.hasOwn(files, rel);
    ledger.settle(PLUGIN_PREFIX + rel, path, decision, {
      sources: kept ? record?.sources : sources,
    });
  }
  if (!dryRun && empty) removeEmptyDirs([join(dir, "hooks"), join(dir, ".claude-plugin"), dir]);
}

/** Each Grok hook file the definitions give, with the source it comes from. */
function grokFiles(
  places: Places,
  definitions: Readonly<Record<string, HookEvents>>,
  defs: Definitions,
  ledger: Ledger,
) {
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
  return files;
}

/** Grok's hooks: one file per definition, `~/.grok/hooks/<program>-<source>.json`. */
export function grokHooks(ctx: HookCtx, ledger: Ledger) {
  const { places, defs, dryRun } = ctx;
  const cell = ctx.kinds.grok?.agentHooks;
  if (cell?.style !== "files") return;
  const dir = cell.dir();
  const prefix = "agentHooks/grok/";
  const files = grokFiles(places, hookDefinitions(ctx, "grok"), defs, ledger);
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
          if (!replaceIfUnchanged(places, path, current, textValue(decision), 0o644)) {
            ledger.skip(path, changedWhileWriting(places, path));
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
