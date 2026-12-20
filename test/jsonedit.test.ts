import { describe, expect, it } from "vite-plus/test";
import { editJsonText } from "../src/io/jsonedit.ts";

/** Applies `change` to the parsed text and returns the edited text, which must parse to the result. */
function edit(text: string, change: (raw: Record<string, unknown>) => void) {
  const before = JSON.parse(text) as Record<string, unknown>;
  const after = JSON.parse(text) as Record<string, unknown>;
  change(after);
  const out = editJsonText(text, before, after);
  expect(out).toBeDefined();
  expect(JSON.parse(out!)).toEqual(after);
  return out!;
}

describe("editJsonText", () => {
  it("returns undefined when valid JSON is too deeply nested for an offset tree", () => {
    const depth = 12_000;
    const text = `{"keep":${"[".repeat(depth)}0${"]".repeat(depth)},"remove":true}`;
    const before = JSON.parse(text) as Record<string, unknown>;
    expect(editJsonText(text, before, { keep: before.keep })).toBeUndefined();
  });

  it("appends to a one-line array on the same line", () => {
    const text = `{\n  "agents": ["claude-code"],\n  "sources": [{ "id": "a", "git": "x" }]\n}\n`;
    expect(
      edit(text, (raw) => {
        raw.sources = [...(raw.sources as unknown[]), { id: "b", git: "y" }];
      }),
    ).toBe(
      `{\n  "agents": ["claude-code"],\n  "sources": [{ "id": "a", "git": "x" }, { "id": "b", "git": "y" }]\n}\n`,
    );
  });

  it("appends to a multi-line array as its items are laid out", () => {
    const text = `{\n  "sources": [\n    {\n      "id": "a",\n      "git": "x"\n    }\n  ],\n  "fleet": [\n    "one"\n  ]\n}\n`;
    expect(
      edit(text, (raw) => {
        raw.sources = [...(raw.sources as unknown[]), { id: "b", git: "y" }];
        raw.fleet = ["one", "two"];
      }),
    ).toBe(
      `{\n  "sources": [\n    {\n      "id": "a",\n      "git": "x"\n    },\n    {\n      "id": "b",\n      "git": "y"\n    }\n  ],\n  "fleet": [\n    "one",\n    "two"\n  ]\n}\n`,
    );
  });

  it("adds a member to an object, and fills an empty array", () => {
    const text = `{\n  "agents": "all",\n  "sources": []\n}\n`;
    expect(
      edit(text, (raw) => {
        raw.sources = [{ id: "b", git: "y" }];
        raw.fleet = ["h"];
      }),
    ).toBe(
      `{\n  "agents": "all",\n  "sources": [\n    {\n      "id": "b",\n      "git": "y"\n    }\n  ],\n  "fleet": ["h"]\n}\n`,
    );
  });

  it("removes items with their commas, and edits nested values in place", () => {
    const text = `{\n  "sources": [\n    { "id": "a", "git": "x" },\n    { "id": "b", "git": "y", "exclude": ["k"] },\n    { "id": "c", "git": "z" }\n  ],\n  "fleet": ["h"]\n}\n`;
    const removed = edit(text, (raw) => {
      raw.sources = (raw.sources as Record<string, unknown>[]).filter((s) => s.id === "b");
      delete raw.fleet;
    });
    expect(removed).toBe(
      `{\n  "sources": [\n    { "id": "b", "git": "y", "exclude": ["k"] }\n  ]\n}\n`,
    );
    expect(
      edit(removed, (raw) => {
        (raw.sources as Record<string, unknown>[])[0]!.exclude = ["k", "l"];
      }),
    ).toBe(`{\n  "sources": [\n    { "id": "b", "git": "y", "exclude": ["k", "l"] }\n  ]\n}\n`);
  });

  it("removes separate runs and appends after the last surviving member", () => {
    const text = '{ "a": 0, "b": 1, "c": 2, "d": 3, "e": [0, 1, 2, 3, 4], "f": 5 }';
    const after = { b: 10, e: [1, 3], g: 6, h: 7 };
    expect(editJsonText(text, JSON.parse(text), after)).toBe(
      '{ "b": 10, "e": [1, 3], "g": 6, "h": 7 }',
    );
  });

  it("declines an insertion before a surviving member", () => {
    expect(editJsonText('{"a":1,"c":3}', { a: 1, c: 3 }, { a: 1, b: 2, c: 3 })).toBeUndefined();
  });

  it("keeps CRLF line endings and tabs", () => {
    const text = `{\r\n\t"sources": [\r\n\t\t{ "id": "a", "git": "x" }\r\n\t]\r\n}\r\n`;
    expect(
      edit(text, (raw) => {
        raw.sources = [...(raw.sources as unknown[]), { id: "b", git: "y" }];
      }),
    ).toBe(
      `{\r\n\t"sources": [\r\n\t\t{ "id": "a", "git": "x" },\r\n\t\t{ "id": "b", "git": "y" }\r\n\t]\r\n}\r\n`,
    );
  });

  it("gives up on text it can't follow, so the caller writes the whole file", () => {
    const text = `{ "sources": [] } // note`;
    expect(editJsonText(text, { sources: [] }, { sources: [1] })).toBeUndefined();
  });

  it("R8-8. says which key a manifest repeats when it writes the file out whole", () => {
    const text = `{\n  "agents": ["codex"],\n  "agents": ["claude-code"]\n}\n`;
    const notes: string[] = [];
    const before = JSON.parse(text) as Record<string, unknown>;
    expect(editJsonText(text, before, { ...before, fleet: ["box"] }, notes)).toBeUndefined();
    expect(notes.join("\n")).toContain('"agents"');
  });

  it("R8-9. keeps the layout when every member of an object is replaced", () => {
    // Dropping every member and adding one makes two edits of the same span: the second lands on
    // text the first already shortened, the result fails its own check, and the whole file is
    // rewritten with two-space indents and LF.
    const text = `{\r\n\t"agents": ["codex"],\r\n\t"forks": {\r\n\t\t"a": { "from": "x/y", "path": "a", "base": "1" }\r\n\t}\r\n}\r\n`;
    const before = JSON.parse(text) as Record<string, unknown>;
    const after = { ...before, forks: { b: { from: "x/y", path: "b", base: "2" } } };
    const out = editJsonText(text, before, after);
    expect(out).toBeDefined();
    expect(out).toContain('\r\n\t"agents": ["codex"],\r\n');
    expect(out).toContain(
      '\t"forks": {\r\n\t\t"b": { "from": "x/y", "path": "b", "base": "2" }\r\n\t}',
    );
    expect(JSON.parse(out!)).toEqual(after);
  });

  it("R8-9. keeps the layout when every member of a one-line object is replaced", () => {
    const text = `{\n\t"forks": { "a": 1, "b": 2 },\n\t"agents": ["codex"]\n}\n`;
    const before = JSON.parse(text) as Record<string, unknown>;
    const after = { ...before, forks: { c: 3 } };
    expect(editJsonText(text, before, after)).toBe(
      `{\n\t"forks": { "c": 3 },\n\t"agents": ["codex"]\n}\n`,
    );
  });

  it("keeps a string that holds brackets and line breaks as it is when an array is appended to", () => {
    const text = `{\n  "notes": ["[ a ]"]\n}\n`;
    expect(
      edit(text, (raw) => {
        raw.notes = [...(raw.notes as unknown[]), "[ b ]\nc"];
      }),
    ).toBe(`{\n  "notes": ["[ a ]", "[ b ]\\nc"]\n}\n`);
  });

  it("lays a new member out with the file's lone-CR line ends", () => {
    const text = `{\r  "a": 1\r}\r`;
    const out = editJsonText(text, { a: 1 }, { a: 1, b: { c: 2 } });
    expect(out).toBe(`{\r  "a": 1,\r  "b": { "c": 2 }\r}\r`);
  });
});
