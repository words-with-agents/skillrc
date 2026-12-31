// Edits one key path at a time in a JSON or JSONC config file that the agent and the user also
// write, such as ~/.claude.json or opencode.jsonc. Every byte outside the edited entry stays as it
// was: comments, key order, layout, a byte order mark, line endings, the file's mode. The file is
// replaced through a temporary file, and only if it still holds what was read.
//
// jsonc-parser's `modify` is not used for the edits: it moves a comment that trails the last member
// behind a new one, deletes a neighbour's comments with a removed member, and reformats every
// member on a one-line object's line. An offset tree places the edits here instead. These files grow
// to tens of MB, so strict JSON is read with JSON.parse, and its tree has only the edited path.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { Edit, Node, ParseError } from "jsonc-parser";
import { sameValue } from "./entries.ts";
import { errorMessage } from "./errors.ts";
import { dict, isErrno, isRecord, lstat, withoutBom } from "./fs.ts";
import { tildify } from "./home.ts";
import {
  block,
  indentAt,
  inline,
  type Layout,
  layoutOf,
  lineStart,
  loadJsonc,
  memberParts,
  pathTree,
  startsLine,
} from "./jsontext.ts";
import type { Places } from "fleethosts/places";

export type ConfigFormat = "json" | "jsonc";

/** Object keys from the root to an entry, such as `["mcpServers", "github"]`. */
export type KeyPath = readonly string[];

/**
 * Sets the value at `path`, creating missing objects on the way; an undefined value removes it.
 * With `item`, `path` names a list and the edit is to its item at that index: replaced, removed, or
 * added when the index is the list's length (a missing list is created with it). With `insert`,
 * the value goes before the item at that index instead of replacing it.
 */
export interface KeyEdit {
  path: KeyPath;
  value?: unknown;
  item?: number;
  insert?: boolean;
}

/** A file that does not parse, or an edit that can't be placed in its text. */
class ConfigEditError extends Error {}

/** JSONC for a `.jsonc` file, else JSON. */
const formatOf = (file: string): ConfigFormat => (file.endsWith(".jsonc") ? "jsonc" : "json");

/**
 * The offset tree of `text`, whose root must be an object. JSON allows neither comments nor
 * trailing commas; JSONC allows both.
 */
function treeOf(text: string, format: ConfigFormat): Node {
  const errors: ParseError[] = [];
  let root: Node | undefined;
  try {
    root = loadJsonc().parseTree(text, errors, {
      disallowComments: format === "json",
      allowTrailingComma: format === "jsonc",
      allowEmptyContent: false,
    });
  } catch (error) {
    // Nesting too deep for the parser's recursion.
    if (error instanceof RangeError) throw new ConfigEditError("it is nested too deeply to edit");
    throw error;
  }
  if (!root || errors.length > 0)
    throw new ConfigEditError(
      `it is not valid ${format === "json" ? "JSON" : "JSONC"} (at offset ${errors[0]?.offset ?? 0})`,
    );
  if (root.type !== "object") throw new ConfigEditError("it does not hold a JSON object");
  return root;
}

/** The members of an object node as `dict`, every value read through `valueOf`. */
function objectValue(node: Node): Record<string, unknown> {
  return dict(
    (node.children ?? []).map((member) => {
      const [key, value] = memberParts(member);
      return [key.value, valueOf(value)];
    }),
  );
}

/** The value a tree holds, every object a `dict` so no key reaches Object.prototype. */
function valueOf(node: Node): unknown {
  if (node.type === "array") return (node.children ?? []).map(valueOf);
  if (node.type === "object") return objectValue(node);
  return node.value;
}

/** Past this, jsonc-parser reads the file: its recursion decides what is too deep to edit. */
const MAX_NATIVE_DEPTH = 500;

/**
 * Takes the prototype off every object JSON.parse made in `value`, so no key reaches
 * Object.prototype. Returns false when jsonc-parser has to read the text instead: it nests too
 * deeply, or a key holds a backslash. V8 can match a key written with an escape by its raw text
 * (Node 24 reads the key of `{"":{},"\u00e9":1}` as a backslash), and such a key always holds one.
 */
function dropPrototypes(value: unknown, depth = 0): boolean {
  if (depth > MAX_NATIVE_DEPTH) return false;
  if (Array.isArray(value)) return value.every((item) => dropPrototypes(item, depth + 1));
  if (!isRecord(value)) return true;
  Object.setPrototypeOf(value, null);
  return Object.keys(value).every(
    (key) => !key.includes("\\") && dropPrototypes(value[key], depth + 1),
  );
}

interface ParsedConfig {
  root: Record<string, unknown>;
  /** The offset tree, complete at least along `path`. */
  tree: (path: KeyPath) => Node;
}

/** What `text` holds. Throws ConfigEditError when it does not parse or is not an object. */
function parseConfigText(text: string, format: ConfigFormat): ParsedConfig {
  if (format === "json") {
    let root: unknown;
    try {
      root = JSON.parse(text);
    } catch {
      // jsonc-parser reads it below, and names the offset of the error.
    }
    if (isRecord(root) && dropPrototypes(root))
      return { root, tree: (path) => pathTree(text, path) };
  }
  const tree = treeOf(text, format);
  return { root: objectValue(tree), tree: () => tree };
}

/**
 * Whether `value`, read from JSON, is `expected`. Compares in place, since the canonical text of a
 * large file takes several times its size; that text decides only where the two differ.
 */
function holds(value: unknown, expected: unknown): boolean {
  if (value === expected) return true;
  if (Array.isArray(value) && Array.isArray(expected) && value.length === expected.length)
    return value.every((item, index) => holds(item, expected[index]));
  if (isRecord(value) && isRecord(expected)) {
    const keys = Object.keys(value);
    if (
      keys.length === Object.keys(expected).length &&
      keys.every((key) => Object.hasOwn(expected, key) && holds(value[key], expected[key]))
    )
      return true;
  }
  return sameValue(value, expected);
}

/** The value at `path` in `root`, or undefined when any key on the way is missing. */
export function valueAt(root: unknown, path: KeyPath): unknown {
  let node = root;
  for (const key of path) {
    if (!isRecord(node) || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

/** `root` with `value` at `path`, or without the key when `value` is undefined. */
function withValue(root: Record<string, unknown>, path: KeyPath, value: unknown) {
  const [key, ...rest] = path;
  if (key === undefined) throw new ConfigEditError("an edit needs a key");
  const copy = dict(Object.entries(root));
  if (rest.length === 0) {
    if (value === undefined) delete copy[key];
    else copy[key] = value;
    return copy;
  }
  const child = copy[key];
  if (isRecord(child)) copy[key] = withValue(child, rest, value);
  else if (value !== undefined) copy[key] = withValue(dict(), rest, value);
  return copy;
}

/** `root` with the list at `path` edited at `index`, as `KeyEdit.item` describes. */
function withItem(
  root: Record<string, unknown>,
  path: KeyPath,
  index: number,
  value: unknown,
  insert?: boolean,
) {
  const list = valueAt(root, path);
  const items = Array.isArray(list) ? [...list] : [];
  if (value === undefined) items.splice(index, 1);
  else if (insert) items.splice(index, 0, value);
  else items[index] = value;
  return withValue(root, path, items);
}

/** `value` wrapped in an object per key of `path`. */
const nest = (path: KeyPath, value: unknown): unknown =>
  path.reduceRight<unknown>((inner, key) => dict([[key, inner]]), value);

/** The text an edit is placed in, and how that text is laid out. */
interface Place extends Layout {
  text: string;
}

const endOf = (node: Node) => node.offset + node.length;

/** The first line break at or after `from`. */
function nextLineBreak(text: string, from: number) {
  const lineBreak = /\r\n?|\n/g;
  lineBreak.lastIndex = from;
  return lineBreak.exec(text);
}

/** Past spaces and comments from `from`, and past line breaks too when `lines`. */
function skip({ text }: Place, from: number, lines: boolean) {
  let at = from;
  for (;;) {
    const c = text[at];
    if (c === " " || c === "\t" || (lines && (c === "\n" || c === "\r"))) at++;
    else if (c === "/" && text[at + 1] === "/") {
      at = nextLineBreak(text, at)?.index ?? text.length;
    } else if (c === "/" && text[at + 1] === "*") {
      const end = text.indexOf("*/", at + 2) + 2;
      if (!lines && /[\r\n]/.test(text.slice(at, end))) return at;
      at = end;
    } else return at;
  }
}

/** The offset of the comma after `node`, if one follows it. */
function commaAfter(place: Place, node: Node) {
  const at = skip(place, endOf(node), true);
  return place.text[at] === "," ? at : undefined;
}

/** `text` as a list item, or as member `key` of an object. */
const entryOf = (key: string | undefined, text: string) =>
  key === undefined ? text : `${JSON.stringify(key)}: ${text}`;

/** Adds `item` to an object or list that holds no member: nothing, or only comments. */
function insertFirst(place: Place, object: Node, key: string | undefined, item: unknown): Edit[] {
  const { text, eol, unit } = place;
  const close = endOf(object) - 1;
  const indent = indentAt(text, object.offset);
  const entry = entryOf(key, block(item, indent + unit, place));
  const inner = text.slice(object.offset + 1, close);
  if (/^\s*$/.test(inner))
    return [
      {
        offset: object.offset + 1,
        length: inner.length,
        content: `${eol}${indent}${unit}${entry}${eol}${indent}`,
      },
    ];
  // Only comments inside: the entry goes after them.
  if (startsLine(text, close))
    return [
      { offset: lineStart(text, close), length: 0, content: `${indent}${unit}${entry}${eol}` },
    ];
  return [{ offset: close, length: 0, content: `${eol}${indent}${unit}${entry}${eol}${indent}` }];
}

/** An entry to add: a member's key, or undefined for a list item, and its value. */
type NewEntry = readonly [key: string | undefined, item: unknown];

/** Adds `entries` in order after `last`, the last member of an object or list. */
function insertAfter(place: Place, last: Node, entries: readonly NewEntry[]): Edit[] {
  const { text, eol } = place;
  const comma = commaAfter(place, last);
  const end = comma === undefined ? endOf(last) : comma + 1;
  if (!startsLine(text, last.offset)) {
    const added = entries.map(([key, item]) => entryOf(key, inline(item))).join(", ");
    return [{ offset: end, length: 0, content: comma === undefined ? `, ${added}` : ` ${added},` }];
  }
  // On a line of its own, after a comment that trails the last member.
  const indent = indentAt(text, last.offset);
  const at = skip(place, end, false);
  const added = entries
    .map(([key, item]) => `${eol}${indent}${entryOf(key, block(item, indent, place))}`)
    .join(",");
  if (comma !== undefined) return [{ offset: at, length: 0, content: `${added},` }];
  if (at === end) return [{ offset: end, length: 0, content: `,${added}` }];
  return [
    { offset: end, length: 0, content: "," },
    { offset: at, length: 0, content: added },
  ];
}

/** The members of `object` with the key `key`: more than one when the text repeats it. */
const membersNamed = (object: Node, key: string) =>
  (object.children ?? []).filter((member) => memberParts(member)[0].value === key);

/** Adds `item` after the last entry of `object`, as member `key`, or of a list when no key. */
function insertMember(place: Place, object: Node, key: string | undefined, item: unknown): Edit[] {
  const last = object.children?.at(-1);
  return last ? insertAfter(place, last, [[key, item]]) : insertFirst(place, object, key, item);
}

/** Replaces the value of `member`. */
function replaceValue(place: Place, member: Node, value: unknown): Edit {
  const [, { offset, length }] = memberParts(member);
  return { offset, length, content: block(value, indentAt(place.text, offset), place) };
}

/**
 * Removes the lines `member` is on, with its comma and a comment that trails it. Undefined when
 * it shares them with something else.
 */
function removeLines(place: Place, member: Node): Edit | undefined {
  const { text } = place;
  if (!startsLine(text, member.offset)) return undefined;
  const comma = commaAfter(place, member);
  let stop = skip(place, comma === undefined ? endOf(member) : comma + 1, false);
  if (stop !== text.length && text[stop] !== "\n" && text[stop] !== "\r") return undefined;
  if (text[stop] === "\r") stop++;
  if (text[stop] === "\n") stop++;
  const first = lineStart(text, member.offset);
  return { offset: first, length: stop - first, content: "" };
}

/** Removes `member` from `object`, or an item from a list. */
function removeMember(place: Place, object: Node, member: Node): Edit[] {
  const { text } = place;
  const members = object.children ?? [];
  const index = members.indexOf(member);
  const start = member.offset;
  const end = endOf(member);
  const comma = commaAfter(place, member);
  const previous = members[index - 1];
  const previousComma = previous && commaAfter(place, previous);
  const close = endOf(object) - 1;
  if (members.length === 1) {
    const rest =
      text.slice(object.offset + 1, start) +
      text.slice(comma === undefined ? end : comma + 1, close);
    if (/^\s*$/.test(rest))
      return [{ offset: object.offset + 1, length: close - object.offset - 1, content: "" }];
  }
  const lines = removeLines(place, member);
  if (lines) {
    // The last member: the comma before it goes too.
    if (comma === undefined && previousComma !== undefined)
      return [lines, { offset: previousComma, length: 1, content: "" }];
    return [lines];
  }
  const next = members[index + 1];
  if (next && comma === end && /^\s*$/.test(text.slice(comma + 1, next.offset)))
    return [{ offset: start, length: next.offset - start, content: "" }];
  const delimiter = comma ?? previousComma;
  if (comma === end) return [{ offset: start, length: end + 1 - start, content: "" }];
  if (
    comma === undefined &&
    previousComma !== undefined &&
    /^\s*$/.test(text.slice(previousComma + 1, start))
  )
    return [{ offset: previousComma, length: end - previousComma, content: "" }];
  const edits = [{ offset: start, length: end - start, content: "" }];
  if (delimiter !== undefined) edits.push({ offset: delimiter, length: 1, content: "" });
  return edits;
}

/** Puts `value` in the list `list` before its item `at`, after a comment that trails the item before. */
function insertBefore(place: Place, list: Node, index: number, at: Node, value: unknown): Edit {
  const { text, eol } = place;
  const previous = list.children?.[index - 1];
  const comma = previous && commaAfter(place, previous);
  let boundary = (comma ?? list.offset) + 1;
  const firstNonSpace = () => {
    const gap = text.slice(boundary, at.offset);
    return boundary + gap.length - gap.trimStart().length;
  };
  if (previous) {
    const trivia = firstNonSpace();
    if (
      text.startsWith("//", trivia) &&
      lineStart(text, trivia) === lineStart(text, endOf(previous))
    ) {
      const end = nextLineBreak(text, trivia);
      if (end) boundary = end.index + end[0].length;
    }
  }
  const offset = firstNonSpace();
  const indent = indentAt(text, offset);
  const content = startsLine(text, offset)
    ? `${block(value, indent, place)},${eol}${indent}`
    : `${inline(value)}, `;
  return { offset, length: 0, content };
}

/** `text` with the item `index` of the list `list` (named `where`) set, removed or inserted. */
function editListItem(
  place: Place,
  list: Node,
  where: string,
  { index, value, insert }: { index: number; value: unknown; insert?: boolean },
): string {
  const { text } = place;
  if (list.type !== "array") throw new ConfigEditError(`${where} is not a list`);
  const items = list.children ?? [];
  const at = items[index];
  if (value === undefined) return at ? applyEdits(text, removeMember(place, list, at)) : text;
  if (at && insert) return applyEdits(text, [insertBefore(place, list, index, at, value)]);
  if (at) {
    const content = block(value, indentAt(text, at.offset), place);
    return applyEdits(text, [{ offset: at.offset, length: at.length, content }]);
  }
  if (index !== items.length) throw new ConfigEditError(`${where} has no item ${index}`);
  return applyEdits(text, insertMember(place, list, undefined, value));
}

/** The object at `path` in the tree `root`; undefined when a key is missing, repeated or no object. */
function objectAt(root: Node, path: KeyPath): Node | undefined {
  let object = root;
  for (const key of path) {
    const [member, repeated] = membersNamed(object, key);
    if (!member || repeated) return undefined;
    const [, node] = memberParts(member);
    if (node.type !== "object") return undefined;
    object = node;
  }
  return object;
}

/**
 * The edits of the text for the run from `edits[start]` on whose edits each add, replace or remove
 * another member of one object, and how many of `edits` they cover. The run stops at an edit whose
 * place or layout the ones before it could change; undefined when that is the first one.
 */
function placeRun(place: Place, root: Node, edits: readonly KeyEdit[], start: number) {
  const { text } = place;
  const parent = edits[start]!.path.slice(0, -1);
  const object = objectAt(root, parent);
  const last = object?.children?.at(-1);
  if (!object || !last) return undefined;
  // Undefined for a key this run can't edit: the text repeats it, or the run already edited it.
  const members = new Map<string, Node | undefined>();
  for (const member of object.children ?? []) {
    const key: string = memberParts(member)[0].value;
    members.set(key, members.has(key) ? undefined : member);
  }
  // The file's layout is the first it uses, so only one set before the object outlives its members.
  // A removal can also join a lone CR to the LF after it.
  const steady = /[\r\n][ \t]+\S/.test(text.slice(0, object.offset + 1)) && !/\r(?!\n)/.test(text);
  const placed: Edit[] = [];
  const added: NewEntry[] = [];
  let next = start;
  for (; next < edits.length; next++) {
    const { path, value, item } = edits[next]!;
    const key = path[parent.length];
    if (key === undefined || item !== undefined || path.length !== parent.length + 1) break;
    if (parent.some((name, at) => name !== path[at])) break;
    const member = members.get(key);
    if (member) {
      if (!steady || !startsLine(text, member.offset)) break;
      // The last member's removal takes the comma before it, which another edit may remove too.
      const edit =
        value !== undefined
          ? replaceValue(place, member, value)
          : member === last
            ? undefined
            : removeLines(place, member);
      if (!edit) break;
      placed.push(edit);
    } else {
      if (members.has(key) || value === undefined) break;
      added.push([key, value]);
    }
    members.set(key, undefined);
  }
  if (next === start) return undefined;
  if (added.length > 0) placed.push(...insertAfter(place, last, added));
  return { placed, count: next - start };
}

/** `text` with `edits`, which do not overlap, copied once however many there are. */
function applyEdits(text: string, edits: readonly Edit[]): string {
  const parts: string[] = [];
  let from = 0;
  for (const { offset, length, content } of edits.toSorted((a, b) => a.offset - b.offset)) {
    parts.push(text.slice(from, offset), content);
    from = offset + length;
  }
  parts.push(text.slice(from));
  return parts.join("");
}

/** Applies one edit to the text of `place`, whose tree is `root`. */
function editOnce(place: Place, root: Node, { path, value, item: index, insert }: KeyEdit): string {
  const { text } = place;
  let object = root;
  for (const [i, key] of path.entries()) {
    const matches = membersNamed(object, key);
    const where = JSON.stringify(path.slice(0, i + 1).join("."));
    // Readers disagree on which of a repeated key counts.
    if (matches.length > 1) throw new ConfigEditError(`it repeats the key ${where}`);
    const member = matches[0];
    if (!member) {
      if (value === undefined) return text;
      if (index !== undefined && index !== 0)
        throw new ConfigEditError(`${where} has no item ${index}`);
      const inner = index === undefined ? value : [value];
      return applyEdits(text, insertMember(place, object, key, nest(path.slice(i + 1), inner)));
    }
    const [, node] = memberParts(member);
    const last = i === path.length - 1;
    if (last && index !== undefined)
      return editListItem(place, node, where, { index, value, insert });
    if (last) {
      if (value === undefined) return applyEdits(text, removeMember(place, object, member));
      return applyEdits(text, [replaceValue(place, member, value)]);
    }
    if (node.type !== "object") {
      if (value === undefined) return text;
      throw new ConfigEditError(`${where} is not an object`);
    }
    object = node;
  }
  return text;
}

/**
 * `text` with `edits` applied, every other byte as it was. Throws ConfigEditError when `text` does
 * not parse, or the result would not hold exactly the edited value.
 */
function editConfigText(text: string, edits: readonly KeyEdit[], format: ConfigFormat): string {
  let out = withoutBom(text);
  const bom = text.slice(0, text.length - out.length);
  let config = parseConfigText(out, format);
  let expected = config.root;
  for (let done = 0; done < edits.length;) {
    const place: Place = { text: out, ...layoutOf(out) };
    const root = config.tree(edits[done]!.path);
    // Placed one by one, each would parse the whole file again.
    const run = placeRun(place, root, edits, done);
    out = run ? applyEdits(out, run.placed) : editOnce(place, root, edits[done]!);
    config = parseConfigText(out, format);
    const placed = edits.slice(done, done + (run?.count ?? 1));
    for (const { path, value, item, insert } of placed)
      expected =
        item === undefined
          ? withValue(expected, path, value)
          : withItem(expected, path, item, value, insert);
    done += placed.length;
  }
  if (!holds(config.root, expected))
    throw new ConfigEditError("the edit could not be placed in its text");
  return bom + out;
}

/** The file's text, or undefined when it does not exist. */
export function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    throw error;
  }
}

/**
 * Writes `text` to `target` through a temporary file with `mode`, and renames it into place only
 * if `target` still holds `snapshot` (undefined: does not exist). Returns whether it did. `step`
 * runs before that check, for tests.
 */
export function replaceIfUnchanged(
  places: Places,
  target: string,
  snapshot: string | undefined,
  text: string,
  mode: number | undefined,
  step?: () => void,
): boolean {
  mkdirSync(dirname(target), { recursive: true });
  // Created with the target's mode, so a 0600 file is never readable by others, not even in its
  // copy; the umask can only narrow the mode, which fchmod restores.
  const temp = `${target}.${places.program}-${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(temp, "wx", mode ?? 0o600);
  let replaced = false;
  try {
    try {
      if (mode !== undefined) fchmodSync(fd, mode);
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    step?.();
    // A program that writes the file without the lock, between this read and the rename, loses its
    // write: a narrow window this check can't close.
    if (readText(target) !== snapshot) return false;
    renameSync(temp, target);
    replaced = true;
    return true;
  } finally {
    if (!replaced) rmSync(temp, { force: true });
  }
}

/**
 * How old a lock folder may be before it was left by a process that died. proper-lockfile, which
 * Claude Code uses, refreshes its lock's mtime every 5 s and takes one 10 s old as stale.
 */
const LOCK_STALE_MS = 10_000;

/**
 * Takes `<file>.lock`, a folder as proper-lockfile makes, which mkdir creates or fails on in one
 * step. Returns its release, or undefined while another holder has it. A stale one is broken.
 */
export function lockFile(file: string, staleMs = LOCK_STALE_MS): (() => void) | undefined {
  const dir = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(dir);
      return () => rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
    }
    const held = statSync(dir, { throwIfNoEntry: false });
    // Released meanwhile: try again.
    if (!held) continue;
    if (Date.now() - held.mtimeMs <= staleMs) return undefined;
    rmSync(dir, { recursive: true, force: true });
  }
  return undefined;
}

export interface ConfigEditOptions {
  /** Default: by the file's extension. */
  format?: ConfigFormat;
  /** Write the file when it does not exist; otherwise a missing file is skipped. */
  create?: boolean;
  /** The mode of a file this creates. Default 0600. An existing file keeps its own. */
  mode?: number;
  dryRun?: boolean;
  /** Hold `<file>.lock` while editing (default true; never in a dry run). */
  lock?: boolean;
  staleMs?: number;
  /** Runs between writing the temporary file and the final check, for tests. */
  step?: () => void;
}

export interface ConfigEditResult {
  /** The file changed, or would in a dry run. */
  changed: boolean;
  /** Not done this time, and worth trying again: the lock was busy, or the file changed meanwhile. */
  skipped?: string;
  /** Not done: the file does not parse, or the edit can't be placed. */
  error?: string;
}

/** The file's object, or why it can't be read. A missing file reads as no root. */
export function readConfigFile(
  file: string,
  format: ConfigFormat = formatOf(file),
): { root?: Record<string, unknown>; error?: string } {
  const text = readText(file);
  if (text === undefined) return {};
  try {
    return { root: parseConfigText(withoutBom(text), format).root };
  } catch (error) {
    if (error instanceof ConfigEditError) return { error: `${tildify(file)}: ${error.message}` };
    throw error;
  }
}

/**
 * Edits `file` with the key edits `plan` returns for the object it holds now (undefined when the
 * file is missing). Follows a link to its target. Under the lock, the file is read once, the edits
 * placed in its text, and the result renamed over it only if the file still holds what was read;
 * otherwise nothing is written and the result says it was skipped.
 */
export function editConfigFile(
  places: Places,
  file: string,
  plan: (root: Record<string, unknown> | undefined) => readonly KeyEdit[],
  options: ConfigEditOptions = {},
): ConfigEditResult {
  const format = options.format ?? formatOf(file);
  let target = file;
  if (lstat(file)?.isSymbolicLink())
    try {
      target = realpathSync(file);
    } catch {
      return {
        changed: false,
        error: `${tildify(file)} is a link to ${readlinkSync(file)}, which does not exist; ${places.program} left it alone`,
      };
    }
  let release: (() => void) | undefined;
  if (!options.dryRun && options.lock !== false) {
    try {
      release = lockFile(target, options.staleMs);
    } catch (error) {
      return { changed: false, error: `${tildify(`${target}.lock`)}: ${errorMessage(error)}` };
    }
    if (!release)
      return {
        changed: false,
        skipped: `${tildify(target)} is locked by another program (${tildify(`${target}.lock`)}); ${places.program} will try again on the next sync`,
      };
  }
  try {
    const snapshot = readText(target);
    let root: Record<string, unknown> | undefined;
    if (snapshot !== undefined)
      try {
        root = parseConfigText(withoutBom(snapshot), format).root;
      } catch (error) {
        if (error instanceof ConfigEditError)
          return { changed: false, error: `${tildify(file)}: ${error.message}` };
        throw error;
      }
    const edits = plan(root);
    if (edits.length === 0) return { changed: false };
    if (snapshot === undefined && !options.create)
      return { changed: false, skipped: `${tildify(file)} does not exist` };
    let out: string;
    try {
      out = editConfigText(snapshot ?? "{}\n", edits, format);
    } catch (error) {
      if (error instanceof ConfigEditError)
        return { changed: false, error: `${tildify(file)}: ${error.message}` };
      throw error;
    }
    if (out === snapshot) return { changed: false };
    if (options.dryRun) return { changed: true };
    const mode = snapshot === undefined ? (options.mode ?? 0o600) : statSync(target).mode & 0o7777;
    if (!replaceIfUnchanged(places, target, snapshot, out, mode, options.step))
      return {
        changed: false,
        skipped: `${tildify(file)} changed while ${places.program} was editing it, so nothing was written; ${places.program} will try again on the next sync`,
      };
    return { changed: true };
  } finally {
    release?.();
  }
}
