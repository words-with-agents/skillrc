// Edits one named table in a TOML config file that the agent and the user also write, such as
// `[mcp_servers.<name>]` in ~/.codex/config.toml or ~/.grok/config.toml, by line range: the
// table's header-form blocks (`[mcp_servers.x]`, `[mcp_servers.x.env]`, …) are replaced, removed,
// or appended, and every other byte stays as it was. smol-toml then checks that the rest of the
// document parses as it did and the entry holds the new value; if not, nothing is returned.
//
// A table written inline (`mcp_servers = { x = { … } }`, `mcp_servers.x = { … }`) or with dotted
// keys (`mcp_servers.x.command = "…"`) has no block of its own to replace, so it is refused.
import { createRequire } from "node:module";
import type * as SmolToml from "smol-toml";
import { sameValue } from "./entries.ts";
import { errorMessage } from "./errors.ts";
import { dict, isRecord } from "./fs.ts";
import type { Places } from "fleethosts/places";

const require = createRequire(import.meta.url);
let tomlModule: typeof SmolToml | undefined;
function loadToml(): typeof SmolToml {
  if (!tomlModule) {
    // SAFETY: "smol-toml" is a direct runtime dependency whose exports match its package types.
    tomlModule = require("smol-toml") as typeof SmolToml;
  }
  return tomlModule;
}

/** One statement of a TOML document: a whole number of lines, ending with its line break. */
interface Statement {
  kind: "header" | "pair" | "blank";
  start: number;
  end: number;
  /** A header's table, or a pair's key (relative to its table). */
  key: string[];
  /** `[[…]]`, an array of tables. */
  array?: boolean;
}

class TomlScanError extends Error {}

/**
 * Splits `text`, which smol-toml parsed, into statements. Only as much of TOML as finding where
 * each statement ends needs: strings, comments, and brackets that span lines.
 */
function* statements(text: string): Generator<Statement> {
  let i = 0;
  const bareKey = /[A-Za-z0-9_-]+/y;
  const spaces = () => {
    while (text[i] === " " || text[i] === "\t") i++;
  };
  /** Past an optional comment to just after the line break, or the end. */
  const lineEnd = () => {
    spaces();
    if (text[i] === "#") while (i < text.length && text[i] !== "\n") i++;
    if (text[i] === "\r") i++;
    if (i < text.length && text[i] !== "\n")
      throw new TomlScanError(`unexpected text at offset ${i}`);
    if (text[i] === "\n") i++;
  };
  /** A quoted string from `i`, as written. */
  const quoted = () => {
    const quote = text.charAt(i);
    const triple = text.startsWith(quote.repeat(3), i);
    const from = i;
    i += triple ? 3 : 1;
    for (;;) {
      if (i >= text.length) throw new TomlScanError(`unterminated string at offset ${from}`);
      if (quote === '"' && text[i] === "\\") i += 2;
      else if (triple ? text.startsWith(quote.repeat(3), i) : text[i] === quote) {
        i += triple ? 3 : 1;
        // A multi-line string may end with one or two of its quotes before the delimiter.
        if (triple) for (let extra = 0; extra < 2 && text[i] === quote; extra++) i++;
        return text.slice(from, i);
      } else if (!triple && text[i] === "\n")
        throw new TomlScanError(`unterminated string at offset ${from}`);
      else i++;
    }
  };
  /** A dotted key: bare parts as written, quoted parts read through smol-toml. */
  const key = () => {
    const parts: string[] = [];
    for (;;) {
      spaces();
      if (text[i] === '"' || text[i] === "'") {
        // SAFETY: a quoted TOML string parses to a string.
        parts.push(loadToml().parse(`k = ${quoted()}`).k as string);
      } else {
        bareKey.lastIndex = i;
        const bare = bareKey.exec(text)?.[0];
        if (!bare) throw new TomlScanError(`expected a key at offset ${i}`);
        parts.push(bare);
        i += bare.length;
      }
      spaces();
      if (text[i] !== ".") return parts;
      i++;
    }
  };
  /** A value: past strings, and past line breaks inside brackets and braces. */
  const value = () => {
    let depth = 0;
    while (i < text.length) {
      const c = text.charAt(i);
      if (c === '"' || c === "'") quoted();
      else if (c === "#") while (i < text.length && text[i] !== "\n") i++;
      else if (c === "\n" || (c === "\r" && text[i + 1] === "\n")) {
        if (depth === 0) return;
        i++;
      } else {
        if (c === "[" || c === "{") depth++;
        else if (c === "]" || c === "}") depth--;
        i++;
      }
    }
  };
  while (i < text.length) {
    const start = i;
    spaces();
    const c = text[i];
    if (c === undefined || c === "#" || c === "\n" || c === "\r") {
      lineEnd();
      yield { kind: "blank", start, end: i, key: [] };
    } else if (c === "[") {
      const array = text[i + 1] === "[";
      i += array ? 2 : 1;
      const table = key();
      if (!text.startsWith(array ? "]]" : "]", i))
        throw new TomlScanError(`expected ] at offset ${i}`);
      i += array ? 2 : 1;
      lineEnd();
      yield { kind: "header", start, end: i, key: table, array };
    } else {
      const pair = key();
      if (text[i] !== "=") throw new TomlScanError(`expected = at offset ${i}`);
      i++;
      value();
      lineEnd();
      yield { kind: "pair", start, end: i, key: pair };
    }
  }
}

const startsWith = (key: readonly string[], prefix: readonly string[]) =>
  prefix.every((part, i) => key[i] === part);

const isBareKey = (part: string) => /^[A-Za-z0-9_-]+$/.test(part);

/** A table key as TOML writes it: bare where it can be, else a basic string. */
const tomlKey = (part: string) => (isBareKey(part) ? part : JSON.stringify(part));

/**
 * The document as smol-toml reads it, every table a `dict`. A parse error says only where: its
 * excerpt of the file can hold a secret, and sync's report can go to a hub.
 */
export function read(text: string): Record<string, unknown> {
  const { parse, TomlError } = loadToml();
  let doc;
  try {
    doc = parse(text, { integersAsBigInt: "asNeeded" });
  } catch (error) {
    if (!(error instanceof TomlError)) throw error;
    throw new Error(
      `${error.message.split("\n")[0]} at line ${error.line}, column ${error.column}`,
    );
  }
  const copy = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(copy)
      : // doctor-disable-next-line typescript/boundaries/no-cross-realm-builtin-instanceof -- smol-toml builds its Dates in this realm
        isRecord(item) && !(item instanceof Date)
        ? dict(Object.entries(item).map(([k, v]) => [k, copy(v)]))
        : item;
  return dict(Object.entries(doc).map(([k, v]) => [k, copy(v)]));
}

/** `doc` without `table.name`, and without `table` once that leaves it empty. */
function without(doc: Record<string, unknown>, table: string, name: string) {
  const out = dict(Object.entries(doc));
  const tables = out[table];
  if (!isRecord(tables)) return out;
  const rest = dict(Object.entries(tables).filter(([key]) => key !== name));
  if (Object.keys(rest).length === 0) delete out[table];
  else out[table] = rest;
  return out;
}

export type TomlTableResult = { text: string } | { refused: string };

function tableEntry(doc: Record<string, unknown>, table: string, name: string): unknown {
  if (!Object.hasOwn(doc, table)) return undefined;
  const tables = doc[table];
  return isRecord(tables) && Object.hasOwn(tables, name) ? tables[name] : undefined;
}

/** The value of `[<table>.<name>]` in `text`, or undefined when it has none. Throws if `text` does not parse. */
export function readTomlTable(text: string, table: string, name: string): unknown {
  return tableEntry(read(text), table, name);
}

const lineBreakOf = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");

/** `[<table>.<name>]` in header form, with its subtables. */
const tableBlock = (table: string, name: string, value: unknown, eol: string) =>
  loadToml()
    .stringify(dict([[table, dict([[name, value]])]]))
    .replace(/\n+$/, "\n")
    .split("\n")
    .join(eol);

/** `text` with `block` after the last table under `table`, else at the end. */
function insertBlock(
  text: string,
  all: readonly Statement[],
  table: string,
  block: string,
  eol: string,
): string {
  const last = all.findLastIndex(
    (statement) => statement.kind === "header" && startsWith(statement.key, [table]),
  );
  if (last === -1) {
    const ended = text === "" || text.endsWith("\n") ? text : text + eol;
    // A blank line before the new table, unless the file is empty or ends with one.
    return ended + (ended === "" || /\n[ \t]*\r?\n$/.test(ended) ? "" : eol) + block;
  }
  let { end } = all[last]!;
  for (const next of all.slice(last + 1)) {
    if (next.kind === "header") break;
    if (next.kind === "pair") end = next.end;
  }
  const lineBreak = end === text.length && !text.endsWith("\n") ? eol : "";
  return text.slice(0, end) + lineBreak + eol + block + text.slice(end);
}

/**
 * `text` with every table of `entries` added in their order, byte for byte as `setTomlTable` adds
 * them one by one, but parsed once. `doc` is `read(text)`. Undefined when the result would not be
 * exactly `doc` plus `entries`; `setTomlTable` then says which entry it refuses, and why.
 */
export function addTomlTables(
  text: string,
  doc: Record<string, unknown>,
  table: string,
  entries: readonly (readonly [name: string, value: unknown])[],
): string | undefined {
  const tables = Object.hasOwn(doc, table) ? doc[table] : dict();
  if (!isBareKey(table) || !isRecord(tables) || !entries.every(([, value]) => isRecord(value)))
    return undefined;
  const eol = lineBreakOf(text);
  try {
    const blocks = entries.map(([name, value]) => tableBlock(table, name, value, eol));
    const out = insertBlock(text, [...statements(text)], table, blocks.join(eol), eol);
    const wanted = dict([
      ...Object.entries(doc),
      [table, dict([...Object.entries(tables), ...entries])],
    ]);
    return sameValue(read(out), wanted) ? out : undefined;
  } catch {
    // The caller's one-by-one edit meets the same mistake and reports it.
    return undefined;
  }
}

/**
 * `text` with the table `[<table>.<name>]` set to `value` (an object), or removed when `value` is
 * undefined, written in header form. `table` is one bare key, such as `mcp_servers`. Refuses, with
 * the reason, when `text` does not parse, the entry is written inline or with dotted keys, or the
 * result would change anything but the entry.
 */
export function setTomlTable(
  places: Places,
  text: string,
  table: string,
  name: string,
  value: unknown,
): TomlTableResult {
  if (!isBareKey(table)) return { refused: `${table} is not a bare TOML key` };
  if (value !== undefined && !isRecord(value))
    return { refused: `${table}.${name} must be a table` };
  const where = `[${table}.${tomlKey(name)}]`;
  let before: Record<string, unknown>;
  let all: Statement[];
  try {
    before = read(text);
    all = [...statements(text)];
  } catch (error) {
    return { refused: `it is not TOML ${places.program} can edit: ${errorMessage(error)}` };
  }
  const entry = [table, name];

  // Where the entry lives: header-form blocks only.
  const blocks: { start: number; end: number }[] = [];
  let current: string[] = [];
  for (const [index, statement] of all.entries()) {
    if (statement.kind === "header") {
      current = statement.key;
      if (statement.array && startsWith(entry, statement.key))
        return { refused: `${table} or ${where} is an array of tables` };
      if (!startsWith(statement.key, entry)) continue;
      // To its last pair: comments and blank lines after that stay, for the table they precede.
      let end = statement.end;
      for (const next of all.slice(index + 1)) {
        if (next.kind === "header") break;
        if (next.kind === "pair") end = next.end;
      }
      blocks.push({ start: statement.start, end });
    } else if (statement.kind === "pair") {
      const key = [...current, ...statement.key];
      if (startsWith(current, entry)) continue;
      if (key.length === 1 && key[0] === table) return { refused: `${table} is written inline` };
      if (!startsWith(key, entry)) continue;
      return {
        refused: `${where} is written ${key.length === 2 ? "inline" : "with dotted keys"}; ${places.program} edits only a [${table}.<name>] table`,
      };
    }
  }

  // Blocks with only blank lines between them, such as [x] and then [x.env] as the program writes
  // them, are one span: removed whole, they leave the lines around them as they were.
  const spans: { start: number; end: number }[] = [];
  for (const block of blocks) {
    const last = spans.at(-1);
    if (last && /^\s*$/.test(text.slice(last.end, block.start))) last.end = block.end;
    else spans.push({ ...block });
  }

  const eol = lineBreakOf(text);
  const body = value === undefined ? "" : tableBlock(table, name, value, eol);
  let out: string;
  if (spans.length > 0) {
    // The new block goes where the first was; the others go.
    out = text;
    for (const [i, block] of [...spans.entries()].reverse()) {
      let { start, end } = block;
      // A removed block takes one blank line with it when one is also before it, or, at the end of
      // the file, the blank line before it.
      if (i > 0 || value === undefined) {
        const after = all.find((statement) => statement.start === end);
        const previous = all.find((statement) => statement.end === start);
        const blank = (statement: Statement) =>
          statement.kind === "blank" && /^\s*$/.test(text.slice(statement.start, statement.end));
        if (after && blank(after) && ((previous && blank(previous)) || start === 0))
          end = after.end;
        else if (end === text.length && previous && blank(previous)) start = previous.start;
      }
      out = out.slice(0, start) + (i === 0 ? body : "") + out.slice(end);
    }
  } else if (value === undefined) return { text };
  else out = insertBlock(text, all, table, body, eol);

  let after: Record<string, unknown>;
  try {
    after = read(out);
  } catch (error) {
    return { refused: `the edited file would not parse: ${errorMessage(error)}` };
  }
  if (!sameValue(without(before, table, name), without(after, table, name)))
    return { refused: `editing ${where} would change other tables, so nothing was written` };
  const written = tableEntry(after, table, name);
  if (value === undefined ? written !== undefined : !sameValue(written, value))
    return { refused: `${where} would not read back as written, so nothing was written` };
  return { text: out };
}

/**
 * Add a root string when absent, or remove only the exact line this function would write.
 * Pass the document from `readToml(text)` or a previous edit of the same text to skip parsing it.
 */
export function manageTomlString(
  text: string,
  key: string,
  value: string,
  enabled: boolean,
  parsed?: Record<string, unknown>,
): { text: string; doc: Record<string, unknown> } | { refused: string } {
  if (!isBareKey(key)) return { refused: "Expected a bare TOML key" };
  const doc = parsed ?? read(text);
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = text.slice(bom.length);
  const line = loadToml()
    .stringify({ [key]: value })
    .trimEnd();
  const assignment = line + (body.includes("\r\n") ? "\r\n" : "\n");
  const current = Object.hasOwn(doc, key) ? doc[key] : undefined;
  if (current === undefined) {
    if (!enabled) return { text, doc };
    const out = bom + assignment + body;
    const after = read(out);
    if (!sameValue(after, { ...doc, [key]: value }))
      return { refused: "The edit changed other settings" };
    return { text: out, doc: after };
  }
  if (current === value) {
    for (const part of statements(body)) {
      if (part.kind === "header") break;
      if (body.slice(part.start, part.end) === assignment) {
        if (enabled) return { text, doc };
        const after = dict(Object.entries(doc));
        delete after[key];
        return { text: bom + body.slice(0, part.start) + body.slice(part.end), doc: after };
      }
    }
  }
  return { refused: `${key} is already set or was edited` };
}
