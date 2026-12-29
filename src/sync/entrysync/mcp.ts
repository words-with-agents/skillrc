// MCP servers: merging them into each agent's config, and `diff mcp/<agent>/<server>`.
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { git, GitError } from "fleethosts/exec";
import { type Places, placePaths } from "fleethosts/places";
import {
  decideEntry,
  dict,
  editConfigFile,
  errorMessage,
  type EntryDecision,
  type KeyEdit,
  lockFile,
  lstat,
  readConfigFile,
  readText,
  readToml,
  readTomlTable,
  replaceIfUnchanged,
  sameValue,
  setTomlTable,
  tildify,
  UserError,
  valueAt,
} from "../../io/index.ts";
import { addTomlTables } from "../../io/tomledit.ts";
import { isMcpAgent, mcpEntries, type McpAgent, type McpEntry } from "../../definitions/index.ts";
import {
  type FileEntry,
  findFileItems,
  itemName,
  itemPath,
  pathsLister,
  treeLister,
} from "../files.ts";
import {
  type AgentKinds,
  type InPlaceSource,
  isVendored,
  type McpCell,
  type Plan,
  type Source,
  type VendoredSource,
} from "../plan.ts";
import { loadState, type OwnedEntry, type State } from "../state.ts";
import {
  collect,
  type Definitions,
  type EntrySource,
  emptyReport,
  Ledger,
  reportEdit,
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

const openCodeSibling = (file: string) =>
  join(dirname(file), file.endsWith(".jsonc") ? "opencode.json" : "opencode.jsonc");

function resolvedConfigPath(file: string): string | undefined {
  try {
    return realpathSync.native(file);
  } catch {
    // A file that is not there has no real path.
    return undefined;
  }
}

function isMissingAlias(record: OwnedEntry, target: string): boolean {
  return record.configTarget === target && !lstat(record.file);
}

/** The one bare key a TOML config keeps its servers under. */
function tomlTable({ key }: McpCell): string {
  const [table] = key;
  if (table === undefined) throw new TypeError("a TOML cell names the table of its servers");
  return table;
}

/**
 * The file an agent's servers are written to. OpenCode reads `opencode.json` or `opencode.jsonc`,
 * which can be one file through a link: the one that is not the link then holds the servers.
 */
function mcpFiles(agent: McpAgent, preferred: string) {
  const alternate = agent === "opencode" ? openCodeSibling(preferred) : undefined;
  const target = alternate === undefined ? undefined : resolvedConfigPath(preferred);
  const aliased =
    alternate !== undefined && target !== undefined && target === resolvedConfigPath(alternate);
  const file =
    aliased && lstat(preferred)?.isSymbolicLink() && !lstat(alternate)?.isSymbolicLink()
      ? alternate
      : preferred;
  const sibling = alternate === undefined ? undefined : openCodeSibling(file);
  return { file, sibling, target, aliased };
}

/** The records of `prefix` by the file they are for, from this config's ledger and the others. */
function recordsByFile(
  prefix: string,
  ledger: Ledger,
  otherMcpEntries: NonNullable<State["otherMcpEntries"]>,
) {
  const byFile = new Map<string, Record<string, OwnedEntry>>();
  const remember = (id: string, record: OwnedEntry) => {
    let records = byFile.get(record.file);
    if (!records) byFile.set(record.file, (records = dict()));
    records[id] = record;
  };
  for (const records of Object.values(otherMcpEntries))
    for (const [id, record] of Object.entries(records))
      if (id.startsWith(prefix)) remember(id, record);
  for (const [id, record] of ledger.owned(prefix)) remember(id, record);
  return byFile;
}

/** Records that name the sibling but belong to `file`, which is the same file through a link. */
function adoptSiblingRecords(
  byFile: Map<string, Record<string, OwnedEntry>>,
  {
    file,
    sibling,
    target,
    aliased,
  }: { file: string; sibling: string; target: string; aliased: boolean },
) {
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

/** Puts the records back: this config's into the ledger, the rest beside it by file. */
function saveRecords(
  byFile: ReadonlyMap<string, Record<string, OwnedEntry>>,
  prefix: string,
  ledger: Ledger,
  otherMcpEntries: NonNullable<State["otherMcpEntries"]>,
  keep: (path: string, id: string) => boolean,
) {
  for (const id of ledger.ids(prefix)) delete ledger.next[id];
  for (const [path, entries] of byFile) {
    const rest = dict(
      Object.entries(otherMcpEntries[path] ?? {}).filter(([id]) => !id.startsWith(prefix)),
    );
    for (const [id, record] of Object.entries(entries)) {
      if (keep(path, id)) ledger.next[id] = record;
      else rest[id] = record;
    }
    if (Object.keys(rest).length > 0) otherMcpEntries[path] = rest;
    else delete otherMcpEntries[path];
  }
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
  const { file, sibling, target, aliased } = mcpFiles(agent, cell.file());
  const prefix = `mcp/${agent}/`;
  const desired = desiredServers(agent, chosen, defs, ledger.report.warnings);
  const byFile = recordsByFile(prefix, ledger, otherMcpEntries);
  if (sibling && target !== undefined)
    adoptSiblingRecords(byFile, { file, sibling, target, aliased });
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
  const base = { places, cell, prefix, defs };
  if (sibling && moving.length > 0) {
    mergeMcp({
      ...base,
      file: sibling,
      names: moving,
      desired: dict(),
      ledger: preview,
      dryRun: true,
      create: false,
    });
    ledger.report.held.push(...preview.report.held);
    ledger.report.errors.push(...preview.report.errors);
  }

  const names = [...new Set([...Object.keys(desired), ...namesIn(here)])].filter(
    (name) => (Object.hasOwn(desired, name) || settled(name, here)) && !preview.next[prefix + name],
  );
  mergeMcp({
    ...base,
    file,
    names,
    desired,
    ledger: here,
    dryRun,
    create: true,
    configTarget: target,
  });
  if (sibling) {
    const removable = oldNames.filter(
      (name) => !Object.hasOwn(desired, name) || here.confirmed.has(prefix + name),
    );
    mergeMcp({
      ...base,
      file: sibling,
      names: removable,
      desired: dict(),
      ledger: old,
      dryRun,
      create: false,
    });
    byFile.set(sibling, old.next);
  }
  byFile.set(file, here.next);
  saveRecords(
    byFile,
    prefix,
    ledger,
    otherMcpEntries,
    (path, id) => path === file || (path === sibling && !here.next[id]),
  );
}

/** One file's merge: the servers wanted there and the ones recorded, as `names`. */
interface McpMerge {
  places: Places;
  file: string;
  cell: McpCell;
  prefix: string;
  names: readonly string[];
  desired: Record<string, McpEntry>;
  defs: Definitions;
  ledger: Ledger;
  dryRun: boolean;
  /** Whether a missing file is created. */
  create: boolean;
  configTarget?: string;
}

interface ServerDecision {
  name: string;
  decision: EntryDecision;
}

function decideServer(m: McpMerge, name: string, current: unknown) {
  return decideEntry({
    file: m.file,
    key: [...m.cell.key, name].join("."),
    current,
    record: m.ledger.record(m.prefix + name, m.file),
    desired: Object.hasOwn(m.desired, name) ? m.desired[name] : undefined,
  });
}

function settleServers(m: McpMerge, done: readonly ServerDecision[]) {
  for (const { name, decision } of done)
    m.ledger.settle(m.prefix + name, m.file, decision, {
      source: m.defs.owner.get(name),
      ...(m.configTarget === undefined ? {} : { configTarget: m.configTarget }),
    });
}

/** Merges the servers of `names` into the file, and settles each one that was merged. */
function mergeMcp(m: McpMerge) {
  if (m.names.length === 0) return;
  if (!m.create && !lstat(m.file)) {
    settleServers(
      m,
      m.names.map((name) => ({ name, decision: decideServer(m, name, undefined) })),
    );
    return;
  }
  const { format } = m.cell;
  if (format === "toml") mergeToml(m);
  else mergeJson(m, format);
}

function mergeJson(m: McpMerge, format: "json" | "jsonc") {
  const { cell } = m;
  let done: ServerDecision[] = [];
  const result = editConfigFile(
    m.places,
    m.file,
    (root) => {
      done = [];
      const edits: KeyEdit[] = [];
      for (const name of m.names) {
        const path = [...cell.key, name];
        const decision = decideServer(m, name, valueAt(root, path));
        done.push({ name, decision });
        if (writes(decision)) edits.push({ path, value: decision.value });
        else if (decision.action === "prune") edits.push({ path });
      }
      return edits;
    },
    { format, create: m.create, dryRun: m.dryRun },
  );
  if (reportEdit(m.ledger, m.file, result)) settleServers(m, done);
}

/** TOML: the text read once, every entry folded into it, written once. */
function mergeToml(m: McpMerge) {
  const { places, file, ledger, dryRun } = m;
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
    foldIntoToml(m, target);
  } finally {
    release?.();
  }
}

/** `text` with every change made at once, when each only adds a server; else undefined. */
function addServers(
  text: string,
  doc: Record<string, unknown>,
  table: string,
  decisions: readonly ServerDecision[],
): string | undefined {
  const added: [string, unknown][] = [];
  for (const { name, decision } of decisions) {
    if (decision.action === "update" || decision.action === "prune") return undefined;
    if (writes(decision)) added.push([name, decision.value]);
  }
  return added.length === 0 ? text : addTomlTables(text, doc, table, added);
}

/** Each change on its own, so that one refused leaves the others. */
function editServers(
  m: McpMerge,
  before: string,
  table: string,
  decisions: readonly ServerDecision[],
) {
  let text = before;
  const done: ServerDecision[] = [];
  for (const { name, decision } of decisions) {
    if (writes(decision) || decision.action === "prune") {
      const edited = setTomlTable(
        m.places,
        text,
        table,
        name,
        writes(decision) ? decision.value : undefined,
      );
      if ("refused" in edited) {
        m.ledger.report.errors.push(
          `${tildify(m.file)}: ${m.prefix}${name} was left as it is: ${edited.refused}`,
        );
        continue;
      }
      text = edited.text;
    }
    done.push({ name, decision });
  }
  return { text, done };
}

function foldIntoToml(m: McpMerge, target: string) {
  const { places, file, ledger, dryRun } = m;
  const snapshot = readText(target);
  const before = snapshot ?? "";
  const table = tomlTable(m.cell);
  let doc: Record<string, unknown>;
  try {
    doc = readToml(before);
  } catch (error) {
    ledger.report.errors.push(`${tildify(file)} is not valid TOML: ${errorMessage(error)}`);
    return;
  }
  const decisions = m.names.map((name) => ({
    name,
    decision: decideServer(m, name, valueAt(doc, [table, name])),
  }));
  const added = addServers(before, doc, table, decisions);
  const { text, done } =
    added === undefined
      ? editServers(m, before, table, decisions)
      : { text: added, done: decisions };
  if (text !== before && !dryRun) {
    const mode = snapshot === undefined ? 0o600 : statSync(target).mode & 0o7777;
    if (!replaceIfUnchanged(places, target, snapshot, text, mode)) {
      ledger.skip(
        file,
        `${tildify(file)} changed while ${places.program} was editing it, so nothing was written; ${places.program} will try again on the next sync`,
      );
      return;
    }
  }
  settleServers(m, done);
}

// ---------------------------------------------------------------------------
// `diff mcp/<agent>/<server>`

function parseMcpEntryId(id: string): { agent: McpAgent; name: string } | undefined {
  const [kind, agent, name, ...rest] = id.split("/");
  return kind === "mcp" && rest.length === 0 && name && isMcpAgent(agent)
    ? { agent, name }
    : undefined;
}

/** Whether `id` names an MCP entry, `mcp/<agent>/<server>`. */
export const isMcpEntryId = (id: string): boolean => parseMcpEntryId(id) !== undefined;

const mcpFile = (path: string, file: string): FileEntry => ({
  kind: "mcp",
  path,
  file,
  agents: [{ agent: "*" }],
  text: readText(file),
});

function vendoredMcpFiles(places: Places, source: VendoredSource, state: State) {
  const records = state.sources[source.id]?.files?.mcp;
  const selected = Object.keys(records?.items ?? {})
    .filter((name) => !records?.selected || records.selected[name]?.includes("*"))
    .map(itemPath);
  return [...findFileItems(source, "mcp", pathsLister(selected), []).keys()].map((path) =>
    mcpFile(
      path,
      join(
        placePaths(places).store(source.id),
        "mcp",
        "live",
        itemName(path),
        posix.basename(path),
      ),
    ),
  );
}

function inPlaceMcpFiles(source: InPlaceSource) {
  const root = source.kind === "clone" ? source.path : source.local;
  if (!lstat(root)?.isDirectory()) return [];
  const followLinks = source.kind === "local" || source.followLinks;
  return [
    ...findFileItems(source, "mcp", treeLister(root, { inPlace: true, followLinks }), []).keys(),
  ].map((path) => mcpFile(path, join(root, ...path.split("/"))));
}

/** The `mcp` definition files of the manifest's sources, as the store and folders hold them now. */
function offlineSources(places: Places, sources: readonly Source[], state: State): EntrySource[] {
  return sources.map((source) => ({
    id: source.id,
    files: isVendored(source) ? vendoredMcpFiles(places, source, state) : inPlaceMcpFiles(source),
  }));
}

/** JSON as `diff` shows it; TOML's big integers as their digits. */
const shown = (value: unknown) =>
  value === undefined
    ? ""
    : `${JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? item.toString() : item), 2)}\n`;

/** The file the entry was written to, which stays its file until a sync moves it. */
function entryFile(agent: McpAgent, cell: McpCell, state: State, id: string): string {
  const currentFile = cell.file();
  const sibling = agent === "opencode" ? openCodeSibling(currentFile) : undefined;
  const record = state.entries?.[id];
  const target = sibling === undefined ? undefined : resolvedConfigPath(currentFile);
  return record &&
    record.file === sibling &&
    !state.otherMcpEntries?.[currentFile]?.[id] &&
    (target === undefined || !isMissingAlias(record, target))
    ? record.file
    : currentFile;
}

function currentServer(cell: McpCell, file: string, name: string): unknown {
  if (cell.format === "toml") {
    const text = readText(file);
    return text === undefined ? undefined : readTomlTable(text, tomlTable(cell), name);
  }
  const read = readConfigFile(file, cell.format);
  if (read.error) throw new UserError(read.error);
  return valueAt(read.root, [...cell.key, name]);
}

/** The patch from `local` to `manifest`, with the entry's id in its headers. */
async function patchOf(places: Places, id: string, current: unknown, desired: unknown) {
  const scratch = mkdtempSync(join(tmpdir(), `${places.program}-diff-`));
  try {
    writeFileSync(join(scratch, "local"), shown(current));
    writeFileSync(join(scratch, "manifest"), shown(desired));
    const args = [
      "diff",
      "--no-index",
      "--no-color",
      "--src-prefix=local/",
      "--dst-prefix=manifest/",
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
  const parsed = parseMcpEntryId(id);
  if (!parsed) throw new UserError(`${id} is not an MCP entry, mcp/<agent>/<server>`);
  const { agent, name } = parsed;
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
  const file = entryFile(agent, cell, state, id);
  const current = currentServer(cell, file, name);
  if (current === undefined && desired === undefined)
    throw new UserError(`${id}: neither ${tildify(file)} nor the manifest has it`);
  if (sameValue(current, desired)) return "";
  return patchOf(places, id, current, desired);
}
