// What the two JSON editors (configfile.ts, jsonedit.ts) share: how they read a file's layout, and
// write a new value to match it (line endings, indentation, where a line starts), and the members
// of a jsonc-parser tree, or of one that has only the members along a path.
import { createRequire } from "node:module";
import type { Node } from "jsonc-parser";

const require = createRequire(import.meta.url);
let jsoncModule: typeof import("jsonc-parser") | undefined;

/** Loads jsonc-parser on first use through its CommonJS entry (its ESM build omits extensions). */
export function loadJsonc(): typeof import("jsonc-parser") {
  if (!jsoncModule) {
    // SAFETY: "jsonc-parser" is a direct runtime dependency whose CJS exports match its package types.
    jsoncModule = require("jsonc-parser") as typeof import("jsonc-parser");
  }
  return jsoncModule;
}

/** Whether two values print the same JSON, key order included, which the editors keep. */
export const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The file's line ending: the first one it uses. */
const eolOf = (text: string) => /\r\n?|\n/.exec(text)?.[0] ?? "\n";

/** One level of the file's indentation: the first indent it holds. */
const indentUnit = (text: string) => /[\r\n]([ \t]+)\S/.exec(text)?.[1] ?? "  ";

export interface Layout {
  eol: string;
  unit: string;
}

export const layoutOf = (text: string): Layout => ({ eol: eolOf(text), unit: indentUnit(text) });

/** The offset where the line holding `at` starts, for `\n`, `\r\n` and lone `\r` alike. */
export const lineStart = (text: string, at: number) =>
  Math.max(text.lastIndexOf("\n", at - 1), text.lastIndexOf("\r", at - 1)) + 1;

/** The whitespace the line holding `at` starts with. */
export function indentAt(text: string, at: number): string {
  const start = lineStart(text, at);
  let end = start;
  while (text[end] === " " || text[end] === "\t") end++;
  return text.slice(start, end);
}

/** Whether `at` is the first thing on its line. */
export const startsLine = (text: string, at: number) =>
  /^[ \t]*$/.test(text.slice(lineStart(text, at), at));

/** `value` laid out on lines, continuing at `indent`. */
export const block = (value: unknown, indent: string, { eol, unit }: Layout) =>
  JSON.stringify(value, null, unit)
    .split("\n")
    .join(eol + indent);

/** `value` on one line, spaced as people write it: `{ "a": 1 }`, `["x"]`. Strings stay as they are. */
export const inline = (value: unknown) =>
  JSON.stringify(value, null, 1).replace(/"(?:\\.|[^"\\])*"|[^"]+/g, (part) =>
    part.startsWith('"')
      ? part
      : part.replace(/\n\s*/g, " ").replace(/\[ /g, "[").replace(/ \]/g, "]"),
  );

/** The key and value nodes of an object's member; parseTree gives every member both. */
export function memberParts(member: Node): [key: Node, value: Node] {
  const [key, value] = member.children ?? [];
  if (key === undefined || value === undefined)
    throw new Error("a JSON member lacks its key or value");
  return [key, value];
}

/**
 * The jsonc-parser tree of `text`, which JSON.parse accepted, with children only for the objects
 * along `path` and for a list at its end, so it stays small however large the file is. A scalar's
 * node has the type "null" and no value: an edit needs only where it is.
 */
export function pathTree(text: string, path: readonly string[]): Node {
  let at = 0;
  const skipSpace = () => {
    while (text.charCodeAt(at) <= 32) at++;
  };
  const skipString = () => {
    let escapes: number;
    do {
      at = text.indexOf('"', at + 1);
      escapes = 0;
      while (text[at - 1 - escapes] === "\\") escapes++;
    } while (escapes % 2 === 1);
    at++;
  };
  const skipValue = () => {
    let depth = 0;
    do {
      const c = text[at];
      if (c === '"') skipString();
      else if (c === "{" || c === "[") {
        depth++;
        at++;
      } else if (c === "}" || c === "]") {
        depth--;
        at++;
      } else if (depth > 0) at++;
      else while (/[^\s,\]}]/.test(text.charAt(at))) at++;
    } while (depth > 0);
  };
  /** `rest` is the path from this value on; undefined off the path. */
  const node = (rest: readonly string[] | undefined): Node => {
    const offset = at;
    const open = text[at];
    const type = open === "{" ? "object" : open === "[" ? "array" : "null";
    if (!rest || type !== (rest.length > 0 ? "object" : "array")) {
      skipValue();
      return { type, offset, length: at - offset };
    }
    const children: Node[] = [];
    at++;
    skipSpace();
    while (text[at] !== "}" && text[at] !== "]") {
      children.push(type === "object" ? member(rest) : node(undefined));
      skipSpace();
      if (text[at] === ",") at++;
      skipSpace();
    }
    at++;
    return { type, offset, length: at - offset, children };
  };
  const member = ([name, ...rest]: readonly string[]): Node => {
    const offset = at;
    skipString();
    const value: unknown = JSON.parse(text.slice(offset, at));
    const key: Node = { type: "string", offset, length: at - offset, value };
    skipSpace();
    at++;
    skipSpace();
    const item = node(value === name ? rest : undefined);
    return { type: "property", offset, length: at - offset, children: [key, item] };
  };
  skipSpace();
  return node(path);
}
