/**
 * Edits JSON text in place: given the value a file holds and the value it should hold, changes only
 * the parts that differ, so a hand-written manifest keeps its layout (one-line arrays, key order,
 * blank lines). A new array item or object member copies the layout of its siblings.
 */

// By the package name: Node loads its UMD main as CommonJS. Its ESM build imports files without
// extensions, which Node can't resolve.
import { type Node as TreeNode, type ParseError, parseTree } from "jsonc-parser";
import { isRecord } from "./fs.ts";
import {
  type Layout,
  block,
  indentAt,
  inline,
  layoutOf,
  memberParts,
  sameJson,
  startsLine,
} from "./jsontext.ts";

interface Node {
  start: number;
  end: number;
  /** Items of an array, members of an object (with the start of their key). */
  items?: Node[];
  members?: { key: string; keyStart: number; value: Node }[];
}

/**
 * The value `text` holds as offsets into it, or undefined unless it is plain JSON: no comments, no
 * trailing commas. Keys an object holds twice, which JSON.parse reads as the last one alone, go
 * into `duplicates`.
 */
function offsets(text: string, duplicates: string[]): Node | undefined {
  const errors: ParseError[] = [];
  // A byte order mark reads as a space, which keeps every offset.
  const root = parseTree(text.replace(/^﻿/, " "), errors, { disallowComments: true });
  if (!root || errors.length > 0) return undefined;
  const node = (tree: TreeNode): Node => {
    const range = { start: tree.offset, end: tree.offset + tree.length };
    const children = tree.children ?? [];
    if (tree.type === "array") return { ...range, items: children.map(node) };
    if (tree.type !== "object") return range;
    const members = children.map((member) => {
      const [key, value] = memberParts(member);
      return { key: String(key.value), keyStart: key.offset, value: node(value) };
    });
    const seen = new Set<string>();
    for (const { key } of members) {
      if (seen.has(key)) duplicates.push(key);
      else seen.add(key);
    }
    return { ...range, members };
  };
  return node(root);
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** The text being edited, how it is laid out, and the edits collected so far. */
interface Editor {
  text: string;
  layout: Layout;
  edits: Edit[];
}

const multiline = ({ text }: Editor, node: Node) => /[\r\n]/.test(text.slice(node.start, node.end));

/** Where new entries go in `container`, after its last entry, laid out like it. */
function addAfter(ed: Editor, container: Node, last: Node | undefined, entries: string[]) {
  if (entries.length === 0) return;
  const { text, edits, layout } = ed;
  const { eol, unit } = layout;
  if (!last) {
    // An empty container gets one entry per line.
    const indent = indentAt(text, container.start);
    edits.push({
      start: container.start + 1,
      end: container.end - 1,
      text: `${eol}${entries.map((entry) => indent + unit + entry).join(`,${eol}`)}${eol}${indent}`,
    });
    return;
  }
  const lineBreak = multiline(ed, container) && startsLine(text, last.start);
  const separator = lineBreak ? `,${eol}${indentAt(text, last.start)}` : ", ";
  edits.push({ start: last.end, end: last.end, text: entries.map((e) => separator + e).join("") });
}

/** How a new value is written next to `sibling` (or in an empty container). */
function valueWriter(ed: Editor, sibling: Node | undefined, container: Node) {
  if (sibling && !multiline(ed, sibling)) return inline;
  const { text, layout } = ed;
  const indent =
    sibling && startsLine(text, sibling.start)
      ? indentAt(text, sibling.start)
      : indentAt(text, container.start) + layout.unit;
  // Beside a multi-line sibling, or alone in an empty container, an object or array gets lines.
  return (value: unknown) =>
    sibling || isRecord(value) || Array.isArray(value)
      ? block(value, indent, layout)
      : inline(value);
}

function replace(ed: Editor, node: Node, value: unknown) {
  ed.edits.push({
    start: node.start,
    end: node.end,
    text: multiline(ed, node)
      ? block(value, indentAt(ed.text, node.start), ed.layout)
      : inline(value),
  });
}

/** Removes entries `drop` (ascending indexes) from a container whose entries span `spans`. */
function removeEntries(
  { edits }: Editor,
  container: Node,
  spans: { start: number; end: number }[],
  drop: number[],
) {
  if (drop.length === spans.length) {
    edits.push({ start: container.start + 1, end: container.end - 1, text: "" });
    return;
  }
  // Each run of dropped entries goes with the comma before it, or for a run at the start, the
  // comma after it.
  for (let i = 0; i < drop.length; i++) {
    const a = drop[i]!;
    let b = a;
    while (drop[i + 1] === b + 1) {
      i++;
      b++;
    }
    const [first, last, previous, next] = [spans[a], spans[b], spans[a - 1], spans[b + 1]];
    if (previous && last) edits.push({ start: previous.end, end: last.end, text: "" });
    else if (first && next) edits.push({ start: first.start, end: next.start, text: "" });
  }
}

function walkArray(ed: Editor, node: Node, items: Node[], from: unknown[], to: unknown[]) {
  const last = items.at(-1);
  // Items appended, or items taken out: each kept item stays where it is.
  if (to.length >= from.length && from.every((item, i) => sameJson(item, to[i]))) {
    addAfter(ed, node, last, to.slice(from.length).map(valueWriter(ed, last, node)));
    return true;
  }
  if (to.length < from.length) {
    const drop: number[] = [];
    let j = 0;
    for (let i = 0; i < from.length; i++)
      if (j < to.length && sameJson(from[i], to[j])) j++;
      else drop.push(i);
    if (j === to.length) {
      removeEntries(ed, node, items, drop);
      return true;
    }
  }
  if (to.length === from.length && items.length === from.length)
    return items.every((item, i) => walk(ed, item, from[i], to[i]));
  replace(ed, node, to);
  return true;
}

function walkObject(
  ed: Editor,
  node: Node,
  members: NonNullable<Node["members"]>,
  from: Record<string, unknown>,
  to: Record<string, unknown>,
) {
  const drop = members.flatMap((member, i) => (Object.hasOwn(to, member.key) ? [] : [i]));
  for (const member of members) {
    if (!Object.hasOwn(to, member.key)) continue;
    const before = Object.hasOwn(from, member.key) ? from[member.key] : undefined;
    // doctor-disable-next-line typescript/boundaries/no-inherited-key-lookup -- Object.hasOwn(to, member.key) guards this read two lines up
    if (!walk(ed, member.value, before, to[member.key])) return false;
  }
  const order = Object.keys(to);
  const added = order.filter((key) => !Object.hasOwn(from, key));
  // Members are appended; a new member that is not last in `to` would change the key order.
  if (added.some((key, i) => order[order.length - added.length + i] !== key)) return false;
  const [first, lastMember] = [members[0], members.at(-1)];
  if (first && lastMember && drop.length === members.length && added.length > 0) {
    // Every member replaced: one edit, laid out like the first member was.
    const write = valueWriter(ed, first.value, node);
    const lineBreak = multiline(ed, node) && startsLine(ed.text, first.keyStart);
    ed.edits.push({
      start: first.keyStart,
      end: lastMember.value.end,
      text: added
        .map((key) => `${JSON.stringify(key)}: ${write(to[key])}`)
        .join(lineBreak ? `,${ed.layout.eol}${indentAt(ed.text, first.keyStart)}` : ", "),
    });
    return true;
  }
  if (drop.length > 0) {
    const spans = members.map((member) => ({ start: member.keyStart, end: member.value.end }));
    removeEntries(ed, node, spans, drop);
  }
  if (added.length === 0) return true;
  const last = members.findLast((member) => Object.hasOwn(to, member.key));
  const write = valueWriter(ed, last?.value, node);
  addAfter(
    ed,
    node,
    last && { start: last.keyStart, end: last.value.end },
    added.map((key) => `${JSON.stringify(key)}: ${write(to[key])}`),
  );
  return true;
}

/** Collects the edits that turn `from` into `to` inside `node`; false when it takes a rewrite. */
function walk(ed: Editor, node: Node, from: unknown, to: unknown): boolean {
  if (sameJson(from, to)) return true;
  if (Array.isArray(from) && Array.isArray(to) && node.items)
    return walkArray(ed, node, node.items, from, to);
  if (isRecord(from) && isRecord(to) && node.members)
    return walkObject(ed, node, node.members, from, to);
  replace(ed, node, to);
  return true;
}

/**
 * Edits `text`, which parses to `before`, so it parses to `after`. Returns undefined when it can't
 * (for example, the offset tree is too deep or an object repeats a key); the caller then writes
 * the whole file. Repeated keys are named in `notes`.
 */
export function editJsonText(
  text: string,
  before: unknown,
  after: unknown,
  notes: string[] = [],
): string | undefined {
  const duplicates: string[] = [];
  let root: Node | undefined;
  try {
    root = offsets(text, duplicates);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
  if (!root) return undefined;
  // JSON.parse keeps the last of a repeated key, which the text's first one does not match.
  if (duplicates.length > 0) {
    notes.push(
      `it repeats the key${duplicates.length > 1 ? "s" : ""} ${[...new Set(duplicates)].map((key) => JSON.stringify(key)).join(", ")}, so it was written out whole with the last of each`,
    );
    return undefined;
  }
  const ed: Editor = { text, layout: layoutOf(text), edits: [] };
  if (!walk(ed, root, before, after)) return undefined;
  // An insertion can start at the same comma as a deletion. Emit it before skipping the comma.
  const parts: string[] = [];
  let start = 0;
  for (const edit of ed.edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
    parts.push(text.slice(start, edit.start), edit.text);
    start = edit.end;
  }
  parts.push(text.slice(start));
  const out = parts.join("");
  try {
    return sameJson(JSON.parse(out.replace(/^﻿/, "")), after) ? out : undefined;
  } catch {
    // An edit that broke the JSON: the caller writes the whole file instead.
    return undefined;
  }
}
