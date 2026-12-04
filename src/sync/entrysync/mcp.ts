// MCP servers: merging them into each agent's config, and `diff mcp/<agent>/<server>`.
import {
  decideEntry,
  dict,
  editConfigFile,
  errorMessage,
  type EntryDecision,
  isRecord,
  type KeyEdit,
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
} from "../../io/index.ts";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { git, GitError } from "fleethosts/exec";
import { type Places, placePaths } from "fleethosts/places";
import {
  type FileEntry,
  findFileItems,
  itemName,
  itemPath,
  pathsLister,
  treeLister,
} from "../files.ts";
import { mcpEntries, MCP_AGENTS, type McpAgent, type McpEntry } from "../../definitions/index.ts";
import { type AgentKinds, isVendored, type McpCell, type Plan, type Source } from "../plan.ts";
import { loadState, type OwnedEntry, type State } from "../state.ts";
import {
  collect,
  type Definitions,
  type EntrySource,
  emptyReport,
  Ledger,
  writes,
} from "./model.ts";

/** Where a link leads, or why it leads nowhere. */
function realFile(places: Places, file: string): { target: string } | { error: string } {
  if (!lstat(file)?.isSymbolicLink()) return { target: file };
  try {
    return { target: realpathSync(file) };
  } catch {
    return { error: `${tildify(file)} is a link to nothing, so ${places.program} left it alone` };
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

export function syncMcp(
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

export function resolvedConfigPath(file: string): string | undefined {
  try {
    return realpathSync.native(file);
  } catch {
    return undefined;
  }
}

export function isMissingAlias(record: OwnedEntry, target: string): boolean {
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
      ledger.report.errors.push(`${tildify(file)} is not valid TOML: ${errorMessage(error)}`);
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
