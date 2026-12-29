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

/** `doc` without the `names` of `table`, and without `table` once that leaves it empty. */
function without(doc: Record<string, unknown>, table: string, names: ReadonlySet<string>) {
  const out = dict(Object.entries(doc));
  const tables = out[table];
  if (!isRecord(tables)) return out;
  const rest = dict(Object.entries(tables).filter(([key]) => !names.has(key)));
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

/** A statement with the text it covers, so an edit moves no offsets. */
interface Piece extends Pick<Statement, "kind" | "key" | "array"> {
  text: string;
}

const pieces = (text: string): Piece[] =>
  Array.from(statements(text), ({ kind, key, array, start, end }) => ({
    kind,
    key,
    array,
    text: text.slice(start, end),
  }));

const joined = (all: readonly Piece[]) => all.map((piece) => piece.text).join("");

const hasCrlf = (text: string) => text.includes("\r\n");

const isBlank = (piece: Piece | undefined) => piece !== undefined && piece.text.trim() === "";

/** `[<table>.<name>]` in header form, with its subtables. */
const tableBlock = (table: string, name: string, value: unknown, eol: string) =>
  pieces(
    loadToml()
      .stringify(dict([[table, dict([[name, value]])]]))
      .replace(/\n+$/, "\n")
      .split("\n")
      .join(eol),
  );

/** Just past the last pair of the table whose header is at `header`: comments after it stay. */
function tableEnd(all: readonly Piece[], header: number): number {
  let end = header + 1;
  for (let i = end; i < all.length && all[i]!.kind !== "header"; i++)
    if (all[i]!.kind === "pair") end = i + 1;
  return end;
}

/** The line break of `all`. `crlf`: the text had `\r\n` before any edit. An edit can only remove the last. */
const lineBreakOf = (all: readonly Piece[], crlf: boolean) =>
  crlf && all.some((piece) => hasCrlf(piece.text)) ? "\r\n" : "\n";

/** Adds `[<table>.<name>]`, which `all` lacks, after the last table under `table`, else at the end. */
function insertTable(all: Piece[], table: string, name: string, value: unknown, crlf: boolean) {
  const eol = lineBreakOf(all, crlf);
  const block = tableBlock(table, name, value, eol);
  const last = all.findLastIndex(
    (piece) => piece.kind === "header" && startsWith(piece.key, [table]),
  );
  const at = last === -1 ? all.length : tableEnd(all, last);
  const tail = all.at(-1);
  if (at === all.length && tail && !tail.text.endsWith("\n")) tail.text += eol;
  // A blank line before the new table, unless the file is empty or ends with one.
  const spaced = last === -1 && (all.length === 0 || (all.length > 1 && isBlank(tail)));
  all.splice(at, 0, ...(spaced ? [] : [{ kind: "blank" as const, key: [], text: eol }]), ...block);
}

/** Sets or removes `[<table>.<name>]` in `all`, or says why not and leaves `all` as it was. */
function editPieces(
  places: Places,
  all: Piece[],
  table: string,
  name: string,
  value: unknown,
  crlf: boolean,
): string | undefined {
  const where = `[${table}.${tomlKey(name)}]`;
  const entry = [table, name];

  // Where the entry lives: header-form blocks only. Blocks with only blank lines between them, such
  // as [x] and then [x.env] as the program writes them, are one span: removed whole, they leave the
  // lines around them as they were.
  const spans: { start: number; end: number }[] = [];
  let current: string[] = [];
  for (let index = 0; index < all.length; index++) {
    const piece = all[index]!;
    if (piece.kind === "header") {
      current = piece.key;
      // Another table's, which is what most are when a bulk edit walks a long file for each entry.
      if (current.length > 1 && (current[1] !== name || current[0] !== table)) continue;
      if (piece.array && startsWith(entry, piece.key))
        return `${table} or ${where} is an array of tables`;
      if (!startsWith(piece.key, entry)) continue;
      const end = tableEnd(all, index);
      const last = spans.at(-1);
      if (last && all.slice(last.end, index).every(isBlank)) last.end = end;
      else spans.push({ start: index, end });
    } else if (piece.kind === "pair") {
      // Only a pair of the root or of [<table>] itself can define the entry.
      if (current.length > 1 || (current.length === 1 && current[0] !== table)) continue;
      const key = [...current, ...piece.key];
      if (key.length === 1 && key[0] === table) return `${table} is written inline`;
      if (!startsWith(key, entry)) continue;
      return `${where} is written ${key.length === 2 ? "inline" : "with dotted keys"}; ${places.program} edits only a [${table}.<name>] table`;
    }
  }

  if (spans.length === 0) {
    if (value !== undefined) insertTable(all, table, name, value, crlf);
    return undefined;
  }
  const block = value === undefined ? [] : tableBlock(table, name, value, lineBreakOf(all, crlf));
  // The new block goes where the first was; the others go.
  for (const [i, span] of [...spans.entries()].reverse()) {
    let { start, end } = span;
    // A removed block takes one blank line with it when one is also before it, or, at the end of
    // the file, the blank line before it.
    if (i > 0 || value === undefined) {
      if (isBlank(all[end]) && (start === 0 || isBlank(all[start - 1]))) end++;
      else if (end === all.length && isBlank(all[start - 1])) start--;
    }
    all.splice(start, end - start, ...(i === 0 ? block : []));
  }
  return undefined;
}

/**
 * `text` with every table of `edits` set, or removed when its value is undefined, in their order,
 * byte for byte as `setTomlTable` edits them one by one, but parsed once. Each name comes once.
 * `doc` is `read(text)`. `refused` says why an entry was left as it is. Undefined when the result
 * would not be exactly `doc` with the other edits; `setTomlTable` then says which it refuses.
 */
export function setTomlTables(
  places: Places,
  text: string,
  doc: Record<string, unknown>,
  table: string,
  edits: readonly (readonly [name: string, value: unknown])[],
): { text: string; refused: Map<string, string> } | undefined {
  if (!isBareKey(table) || !edits.every(([, value]) => value === undefined || isRecord(value)))
    return undefined;
  try {
    const all = pieces(text);
    const crlf = hasCrlf(text);
    const refused = new Map<string, string>();
    // Only how `table` itself is written can refuse a new entry, so one accepted clears the rest.
    let takesNew = false;
    for (const [name, value] of edits) {
      const isNew = value !== undefined && tableEntry(doc, table, name) === undefined;
      if (isNew && takesNew) {
        insertTable(all, table, name, value, crlf);
        continue;
      }
      const reason = editPieces(places, all, table, name, value, crlf);
      if (reason !== undefined) refused.set(name, reason);
      else if (isNew) takesNew = true;
    }
    const made = edits.filter(([name]) => !refused.has(name));
    if (made.length === 0) return { text, refused };
    const out = joined(all);
    const names = new Set(made.map(([name]) => name));
    const after = read(out);
    const same =
      sameValue(without(doc, table, names), without(after, table, names)) &&
      made.every(([name, value]) => sameValue(tableEntry(after, table, name), value));
    return same ? { text: out, refused } : undefined;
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
  let all: Piece[];
  try {
    before = read(text);
    all = pieces(text);
  } catch (error) {
    return { refused: `it is not TOML ${places.program} can edit: ${errorMessage(error)}` };
  }
  const refused = editPieces(places, all, table, name, value, hasCrlf(text));
  if (refused !== undefined) return { refused };
  const out = joined(all);
  if (value === undefined && out === text) return { text };

  let after: Record<string, unknown>;
  try {
    after = read(out);
  } catch (error) {
    return { refused: `the edited file would not parse: ${errorMessage(error)}` };
  }
  const names = new Set([name]);
  if (!sameValue(without(before, table, names), without(after, table, names)))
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
