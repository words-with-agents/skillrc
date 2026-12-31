import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  editConfigFile,
  type KeyEdit,
  lockFile,
  readConfigFile,
  valueAt,
} from "../src/io/configfile.ts";
import { loadJsonc } from "../src/io/jsontext.ts";
import { places } from "./places.ts";

// The text-level edit and parse are private to the module; these run them through a temp file.
const editConfigText = (text: string, edits: KeyEdit[], format: "json" | "jsonc") => {
  const file = join(tempDir(), `config.${format}`);
  writeFileSync(file, text);
  const result = editConfigFile(places(), file, () => edits);
  if (result.error) throw new Error(result.error);
  return read(file);
};
const parseConfigText = (text: string, format: "json" | "jsonc") => {
  const file = join(tempDir(), `config.${format}`);
  writeFileSync(file, text);
  return readConfigFile(file).root;
};

const isWindows = process.platform === "win32";
const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "fleetrc-configfile-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const read = (path: string) => readFileSync(path, "utf8");

const server = { command: "npx", args: ["-y", "github-mcp"], env: { TOKEN: "${GITHUB_TOKEN}" } };
const set = (name: string, value?: unknown): KeyEdit => ({ path: ["mcpServers", name], value });

describe("editConfigText", () => {
  // Shaped like ~/.claude.json: unrelated state around the one key fleetrc owns entries under.
  const claudeJson = `{
  "numStartups": 412,
  "projects": {
    "/home/u/app": { "allowedTools": [], "history": [{ "display": "hi" }] }
  },
  "mcpServers": {
    "mine": {
      "type": "stdio",
      "command": "my-server"
    }
  },
  "userID": "abc"
}
`;

  it("adds an entry and leaves every unrelated byte identical (JSON)", () => {
    const out = editConfigText(claudeJson, [set("github", server)], "json");
    const added = `,
    "github": {
      "command": "npx",
      "args": [
        "-y",
        "github-mcp"
      ],
      "env": {
        "TOKEN": "\${GITHUB_TOKEN}"
      }
    }`;
    const at = claudeJson.indexOf('\n  },\n  "userID"');
    expect(out).toBe(claudeJson.slice(0, at) + added + claudeJson.slice(at));
    expect(valueAt(parseConfigText(out, "json"), ["mcpServers", "github"])).toEqual(server);
  });

  it("replaces and removes an entry with its lines alone", () => {
    const replaced = editConfigText(claudeJson, [set("mine", { command: "other" })], "json");
    expect(replaced).toBe(
      claudeJson.replace(
        `"mine": {\n      "type": "stdio",\n      "command": "my-server"\n    }`,
        `"mine": {\n      "command": "other"\n    }`,
      ),
    );
    const withTwo = editConfigText(claudeJson, [set("github", server)], "json");
    expect(editConfigText(withTwo, [set("github")], "json")).toBe(claudeJson);
    expect(editConfigText(claudeJson, [set("mine")], "json")).toBe(
      claudeJson.replace(/\{\n {4}"mine"[\s\S]*?\n {4}\}\n {2}\}/, "{}"),
    );
  });

  it("creates the parent object at the end, and removing an absent key changes nothing", () => {
    const text = `{\n  "a": 1\n}\n`;
    expect(editConfigText(text, [set("x", { command: "c" })], "json")).toBe(
      `{\n  "a": 1,\n  "mcpServers": {\n    "x": {\n      "command": "c"\n    }\n  }\n}\n`,
    );
    expect(editConfigText(text, [set("x")], "json")).toBe(text);
    expect(editConfigText("{}", [set("x", 1)], "json")).toBe(
      `{\n  "mcpServers": {\n    "x": 1\n  }\n}`,
    );
  });

  // Shaped like opencode.jsonc: comments everywhere, a trailing comma, tabs.
  const opencode = `// global config
{
\t"$schema": "https://opencode.ai/config.json",
\t/* the model */ "model": "x",
\t"mcp": {
\t\t// a server I wrote
\t\t"local": { "type": "local", "command": ["node", "s.js"] }, // keep me
\t\t"last": {
\t\t\t"type": "remote", // remote one
\t\t\t"url": "https://x"
\t\t}, // trailing note
\t},
}
`;
  const mcp = (name: string, value?: unknown): KeyEdit => ({ path: ["mcp", name], value });

  it("keeps every comment and unrelated byte in JSONC when adding, replacing and removing", () => {
    const added = editConfigText(
      opencode,
      [mcp("new", { type: "remote", url: "https://n" })],
      "jsonc",
    );
    expect(added).toBe(
      opencode.replace(
        "}, // trailing note\n",
        `}, // trailing note\n\t\t"new": {\n\t\t\t"type": "remote",\n\t\t\t"url": "https://n"\n\t\t},\n`,
      ),
    );
    expect(editConfigText(added, [mcp("new")], "jsonc")).toBe(opencode);

    const replaced = editConfigText(
      opencode,
      [mcp("last", { type: "remote", url: "https://y" })],
      "jsonc",
    );
    expect(replaced).toBe(
      opencode.replace(
        `{\n\t\t\t"type": "remote", // remote one\n\t\t\t"url": "https://x"\n\t\t}`,
        `{\n\t\t\t"type": "remote",\n\t\t\t"url": "https://y"\n\t\t}`,
      ),
    );

    const removed = editConfigText(opencode, [mcp("local")], "jsonc");
    expect(removed).toBe(
      opencode.replace(
        `\t\t"local": { "type": "local", "command": ["node", "s.js"] }, // keep me\n`,
        "",
      ),
    );
    expect(removed).toContain("// a server I wrote");
  });

  it("adds after a comment that trails the last member, keeping it with that member", () => {
    const text = `{\n  "mcpServers": {\n    "b": 2 // note\n  }\n}\n`;
    expect(editConfigText(text, [set("c", 3)], "jsonc")).toBe(
      `{\n  "mcpServers": {\n    "b": 2, // note\n    "c": 3\n  }\n}\n`,
    );
  });

  it("edits a one-line object on its line, and keeps a byte order mark and CRLF", () => {
    expect(editConfigText(`{"x": 1, "mcpServers": {"a": 1}}`, [set("b", { c: 1 })], "json")).toBe(
      `{"x": 1, "mcpServers": {"a": 1, "b": { "c": 1 }}}`,
    );
    const crlf = `﻿{\r\n  "mcpServers": {\r\n    "a": 1\r\n  }\r\n}\r\n`;
    expect(editConfigText(crlf, [set("b", { c: 1 })], "json")).toBe(
      `﻿{\r\n  "mcpServers": {\r\n    "a": 1,\r\n    "b": {\r\n      "c": 1\r\n    }\r\n  }\r\n}\r\n`,
    );
  });

  it("adds, replaces and removes one list item, leaving its neighbours and comments as they are", () => {
    const at = (item: number, value?: unknown): KeyEdit => ({
      path: ["hooks", "BeforeTool"],
      item,
      value,
    });
    const text = `{\n  "hooks": {\n    "BeforeTool": [\n      { "matcher": "a" } // mine\n    ]\n  }\n}\n`;
    const added = editConfigText(text, [at(1, { b: 1 })], "jsonc");
    expect(added).toBe(
      `{\n  "hooks": {\n    "BeforeTool": [\n      { "matcher": "a" }, // mine\n      {\n        "b": 1\n      }\n    ]\n  }\n}\n`,
    );
    expect(editConfigText(added, [at(1, { b: 2 })], "jsonc")).toBe(
      added.replace('"b": 1', '"b": 2'),
    );
    expect(editConfigText(added, [at(1)], "jsonc")).toBe(text);
    // A missing list is made with the item; an item past the end is refused.
    expect(editConfigText(`{}`, [at(0, 1)], "json")).toBe(
      `{\n  "hooks": {\n    "BeforeTool": [\n      1\n    ]\n  }\n}`,
    );
    expect(() => editConfigText(text, [at(3, 1)], "jsonc")).toThrow(/has no item 3/);
    expect(() => editConfigText(`{"hooks": {"BeforeTool": {}}}`, [at(0, 1)], "json")).toThrow(
      /is not a list/,
    );
    // One line: the item goes on it.
    expect(editConfigText(`{"hooks": {"BeforeTool": [1]}}`, [at(1, 2)], "json")).toBe(
      `{"hooks": {"BeforeTool": [1, 2]}}`,
    );
  });

  it("adds several new keys to one object in order, after its last member", () => {
    const edits = [set("b", { c: 1 }), set("10", [1]), set("a", "x")];
    const block = `"b": {\n      "c": 1\n    },\n    "10": [\n      1\n    ],\n    "a": "x"`;
    // A missing parent and an empty one: the first key opens it.
    expect(editConfigText(`{}\n`, edits, "json")).toBe(
      `{\n  "mcpServers": {\n    ${block}\n  }\n}\n`,
    );
    expect(editConfigText(`{\n  "mcpServers": {}\n}\n`, edits, "json")).toBe(
      `{\n  "mcpServers": {\n    ${block}\n  }\n}\n`,
    );
    // One line: they go on it.
    expect(editConfigText(`{"mcpServers": {"m": 1}, "z": 1.0}`, edits, "json")).toBe(
      `{"mcpServers": {"m": 1, "b": { "c": 1 }, "10": [1], "a": "x"}, "z": 1.0}`,
    );
    // After a trailing comment, without and with a trailing comma, which stays.
    expect(
      editConfigText(`{\n  "mcpServers": {\n    "m": 1 // m\n    // end\n  }\n}`, edits, "jsonc"),
    ).toBe(`{\n  "mcpServers": {\n    "m": 1, // m\n    ${block}\n    // end\n  }\n}`);
    expect(editConfigText(`{\n  "mcpServers": {\n    "m": 1, // m\n  },\n}`, edits, "jsonc")).toBe(
      `{\n  "mcpServers": {\n    "m": 1, // m\n    ${block},\n  },\n}`,
    );
  });

  it.each([
    [
      "CRLF, tabs and a byte order mark",
      `\uFEFF{\r\n\t"mcpServers": {\r\n\t\t"m": 1\r\n\t}\r\n}\r\n`,
    ],
    ["lone CR", `{\r  "mcpServers": {\r    "m": 1\r  }\r}`],
    ["no indentation", `{\n"mcpServers": {\n"m": 1\n}\n}`],
    ["a comment over lines after the last member", `{"mcpServers": {\n  "m": 1 /* a\n b */ }}`],
    ["a comment before the comma", `{"mcpServers": {\n  "m": 1 /* a */ , // b\n}}`],
    ["a trailing comma on one line", `{"mcpServers": { "m": 1, /* c */ }}`],
    ["only a comment inside", `{\n  "mcpServers": {\n    // none\n  }\n}`],
  ])("gives the text that one call per edit gives: %s", (_layout, text) => {
    const edits: KeyEdit[] = [
      set("a", server),
      set("b", { c: [] }),
      // The same key again, then a key inside a new one.
      set("a", 2),
      set("c", {}),
      { path: ["mcpServers", "c", "deep"], value: 1 },
      { path: ["mcpServers", "c", "next"], value: 2 },
      // Removals between additions, one of a key just added.
      set("d", 1),
      set("m"),
      set("e", null),
      set("b"),
      set("absent"),
      set("b", 3),
      // Another object, a list item, and back.
      { path: ["other", "x"], value: 1 },
      { path: ["other", "y"], value: 2 },
      { path: ["mcpServers", "list"], item: 0, value: "i" },
      set("f", 1),
      set("g", 1),
    ];
    const oneByOne = edits.reduce((out, edit) => editConfigText(out, [edit], "jsonc"), text);
    expect(editConfigText(text, edits, "jsonc")).toBe(oneByOne);
  });

  it("refuses the whole call, and leaves the file, when one of several new keys can't be placed", () => {
    const file = join(tempDir(), "config.json");
    const refusal = (text: string, edits: KeyEdit[]) => {
      writeFileSync(file, text);
      const { changed, error } = editConfigFile(places(), file, () => edits);
      expect(changed).toBe(false);
      expect(read(file)).toBe(text);
      return error;
    };
    const added = [set("a", 1), set("b", 2)];
    expect(refusal(`{"mcpServers": {"m": 1}, "mcpServers": {"m": 1}}`, added)).toMatch(
      /repeats the key "mcpServers"$/,
    );
    expect(refusal(`{"mcpServers": {"s": 1, "s": 2}}`, [...added, set("s", 3)])).toMatch(
      /repeats the key "mcpServers.s"$/,
    );
    expect(refusal(`{"mcpServers": 3}`, added)).toMatch(/"mcpServers" is not an object$/);
    expect(
      refusal(`{"mcpServers": {"m": 1}}`, [...added, { path: ["mcpServers", "a", "x"], value: 1 }]),
    ).toMatch(/"mcpServers.a" is not an object$/);
    expect(
      refusal(`{"mcpServers": {"m": 1}}`, [
        ...added,
        { path: ["mcpServers", "l"], item: 1, value: 1 },
      ]),
    ).toMatch(/"mcpServers.l" has no item 1$/);
  });

  it.each([
    ["one member per line", `{\n  "mcpServers": {\n    "a": 1,\n    "b": 2,\n    "c": 3\n  }\n}\n`],
    [
      "comments and a trailing comma",
      `{\n  "mcpServers": {\n    // a\n    "a": 1, // one\n    /* b */ "b": 2,\n    "c": 3 /* c */ , // d\n  }\n}`,
    ],
    [
      "CRLF and a byte order mark",
      `\uFEFF{\r\n\t"mcpServers": {\r\n\t\t"a": 1,\r\n\t\t"b": 2,\r\n\t\t"c": 3\r\n\t}\r\n}`,
    ],
    // The first indent or line break of the file is in a member, so an edit of it changes the layout.
    [
      "the only indent in the first member",
      `{"mcpServers": {\n"a": {\n    "x": 1},\n"b": 2,\n  "c": 3\n}}`,
    ],
    [
      "the only CRLF in the first member",
      `{"mcpServers": { "a": {\r\n"x": 1},\n  "b": 2,\n  "c": 3\n}}`,
    ],
    ["members that share a line", `{\n  "mcpServers": {\n    "a": 1, "b": 2,\n    "c": 3 }\n}`],
    [
      "a member after another's closing brace",
      `{\n  "mcpServers": {\n    "a": {\n      "x": 1\n        }, "b": 2,\n    "c": 3\n  }\n}`,
    ],
    [
      "a lone CR before a LF",
      `{\n  "mcpServers": {\n    "a": 1,\r    "b": 2,\n\n    "c": 3\n  }\n}`,
    ],
  ])("replaces, removes and adds keys as one call per edit does: %s", (_layout, text) => {
    const values = [undefined, 9, { x: { y: [1] } }];
    const orders = ["abcn", "cban", "bnac", "nbca"];
    for (const order of orders)
      for (const first of values)
        for (const rest of values) {
          const edits = order.split("").map((name, i) => set(name, i === 0 ? first : rest));
          const oneByOne = edits.reduce((out, edit) => editConfigText(out, [edit], "jsonc"), text);
          expect(editConfigText(text, edits, "jsonc")).toBe(oneByOne);
        }
  });

  it("refuses the whole call when a key after replaced and removed ones is repeated", () => {
    const file = join(tempDir(), "config.json");
    const text = `{\n  "mcpServers": {\n    "a": 1,\n    "b": 2,\n    "s": 3,\n    "s": 4\n  }\n}\n`;
    writeFileSync(file, text);
    const result = editConfigFile(places(), file, () => [set("a", 5), set("b"), set("s", 6)]);
    expect(result.changed).toBe(false);
    expect(result.error).toMatch(/repeats the key "mcpServers.s"$/);
    expect(read(file)).toBe(text);
  });

  it.each<[string, (i: number) => KeyEdit]>([
    ["new", (i) => set(`new-${i}`, server)],
    ["replaced", (i) => set(`s-${i}`, { command: "other" })],
    ["removed", (i) => set(`s-${i}`)],
    [
      "mixed",
      (i) => [set(`new-${i}`, server), set(`s-${i}`, { command: "other" }), set(`s-${i}`)][i % 3]!,
    ],
  ])("parses the file as often for many %s keys as for three", (_kind, edit) => {
    const seeded = editConfigText(
      claudeJson,
      Array.from({ length: 60 }, (_, i) => set(`s-${i}`, server)),
      "json",
    );
    const parse = vi.spyOn(loadJsonc(), "parseTree");
    const parses = (count: number) => {
      parse.mockClear();
      editConfigText(
        seeded,
        Array.from({ length: count }, (_, i) => edit(i)),
        "json",
      );
      return parse.mock.calls.length;
    };
    try {
      expect(parses(50)).toBe(parses(3));
    } finally {
      parse.mockRestore();
    }
  });

  it("refuses comments in JSON, a repeated key, a non-object on the path, and a non-object root", () => {
    expect(() => editConfigText(`{ // c\n}`, [set("a", 1)], "json")).toThrow(/is not valid JSON/);
    expect(() =>
      editConfigText(`{"mcpServers": {"a": 1}, "mcpServers": {}}`, [set("a", 1)], "json"),
    ).toThrow(/repeats the key "mcpServers"/);
    expect(() => editConfigText(`{"mcpServers": []}`, [set("a", 1)], "json")).toThrow(
      /is not an object/,
    );
    expect(() => editConfigText(`[]`, [set("a", 1)], "json")).toThrow(/not hold a JSON object/);
  });

  it("inserts after the previous item's trailing comment and before the next item's leading comment", () => {
    const edit = { path: ["hooks"], item: 1, insert: true, value: 2 };
    for (const eol of ["\n", "\r\n", "\r"]) {
      const text = ['{"hooks":[', "  1, // first", "  // last", "  3", "]}"].join(eol);
      expect(editConfigText(text, [edit], "jsonc")).toBe(
        ['{"hooks":[', "  1, // first", "  2,", "  // last", "  3", "]}"].join(eol),
      );
    }
    expect(editConfigText('{"hooks":[1, /* last */ 3]}', [edit], "jsonc")).toBe(
      '{"hooks":[1, 2, /* last */ 3]}',
    );
  });
});

describe("a large JSON file", () => {
  // The offset tree of a whole file takes many times the file's size, and ~/.claude.json grows to
  // tens of MB.
  it("is read and edited without a tree of the whole file", () => {
    const parseTree = vi.spyOn(loadJsonc(), "parseTree");
    try {
      const text = `{"projects": {"/p": [{"display": "}\\\\\\"{"}]}, "mcpServers": {"a": 1}, "l": [1, 2]}`;
      expect(parseConfigText(text, "json")).toEqual(JSON.parse(text));
      const edits = [set("a", 2), set("b", 3), { path: ["l"], item: 1 }];
      expect(editConfigText(text, edits, "json")).toBe(
        text.replace(`"a": 1`, `"a": 2, "b": 3`).replace("[1, 2]", "[1]"),
      );
      expect(parseTree).not.toHaveBeenCalled();
    } finally {
      parseTree.mockRestore();
    }
  });

  it("reads escaped keys right, which JSON.parse in Node 24 may not, and no key's prototype", () => {
    const text = `{"":{},"\\u00e9":1,"__proto__":{"x":[{}]}}`;
    const root = parseConfigText(text, "json")!;
    expect(Object.keys(root)).toEqual(["", "é", "__proto__"]);
    const inner = valueAt(parseConfigText(`{"__proto__":{"x":[{}]}}`, "json"), ["__proto__", "x"]);
    expect(Object.getPrototypeOf((inner as unknown[])[0])).toBe(null);
    expect(editConfigText(text, [{ path: ["é"], value: 2 }], "json")).toBe(text.replace("1", "2"));
  });

  it("still refuses an object nested too deeply", () => {
    const text = `{"a":${"[".repeat(50_000)}${"]".repeat(50_000)}}`;
    expect(() => editConfigText(text, [set("x", 1)], "json")).toThrow("nested too deeply to edit");
  });
});

describe("editConfigFile", () => {
  const setup = (text = `{\n  "keep": true\n}\n`) => {
    const dir = tempDir();
    const file = join(dir, ".claude.json");
    writeFileSync(file, text);
    return file;
  };
  const addGithub = () => [set("github", server)];

  it("writes the planned edits from what the file holds", () => {
    const file = setup(`{\n  "mcpServers": { "a": 1 }\n}\n`);
    let seen: unknown;
    const result = editConfigFile(places(), file, (root) => {
      seen = root;
      return [set("b", 2), set("a")];
    });
    expect(result).toEqual({ changed: true });
    expect(seen).toEqual({ mcpServers: { a: 1 } });
    expect(read(file)).toBe(`{\n  "mcpServers": { "b": 2 }\n}\n`);
    expect(readdirSync(join(file, ".."))).toEqual([".claude.json"]);
    expect(editConfigFile(places(), file, () => [set("b", 2)])).toEqual({ changed: false });
  });

  it("discards the interrupted copy and retries against the latest config", () => {
    const dir = tempDir();
    const file = join(dir, "config.jsonc");
    const original = `{\n  // keep\n  "keep": true\n}\n`;
    writeFileSync(file, original, { mode: 0o600 });
    const step = () => {
      throw new Error("interrupted");
    };
    expect(() => editConfigFile(places(), file, addGithub, { step })).toThrow("interrupted");
    expect(read(file)).toBe(original);
    expect(readdirSync(dir)).toEqual(["config.jsonc"]);

    writeFileSync(file, original.replace("true", 'true, "other": 42'));
    expect(editConfigFile(places(), file, addGithub)).toEqual({ changed: true });
    expect(read(file)).toContain('// keep\n  "keep": true, "other": 42');
    expect(readConfigFile(file).root).toEqual({
      keep: true,
      other: 42,
      mcpServers: { github: server },
    });
    if (!isWindows) expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(isWindows)("keeps mode 0600, in the file and in its temporary copy", () => {
    const file = setup();
    chmodSync(file, 0o600);
    const modes: number[] = [];
    const step = () => {
      for (const name of readdirSync(join(file, "..")))
        if (name.endsWith(".tmp")) modes.push(statSync(join(file, "..", name)).mode & 0o777);
    };
    expect(editConfigFile(places(), file, addGithub, { step })).toEqual({ changed: true });
    expect(modes).toEqual([0o600]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(isWindows)("keeps another mode as it was, and creates a missing file at 0600", () => {
    const file = setup();
    chmodSync(file, 0o644);
    editConfigFile(places(), file, addGithub);
    expect(statSync(file).mode & 0o777).toBe(0o644);
    const created = join(tempDir(), "sub", "new.json");
    expect(editConfigFile(places(), created, addGithub)).toEqual({
      changed: false,
      skipped: `${created} does not exist`,
    });
    expect(existsSync(created)).toBe(false);
    expect(editConfigFile(places(), created, addGithub, { create: true })).toEqual({
      changed: true,
    });
    expect(statSync(created).mode & 0o777).toBe(0o600);
    expect(JSON.parse(read(created))).toEqual({ mcpServers: { github: server } });
  });

  it("aborts the write when the file changed mid-write", () => {
    const file = setup();
    const result = editConfigFile(places(), file, addGithub, {
      step: () => writeFileSync(file, `{ "agent": "wrote this" }\n`),
    });
    expect(result.changed).toBe(false);
    expect(result.skipped).toContain("changed while fleetrc was editing it");
    expect(read(file)).toBe(`{ "agent": "wrote this" }\n`);
    expect(readdirSync(join(file, ".."))).toEqual([".claude.json"]);
  });

  it("skips at once while another holder has the lock, and leaves the lock alone", () => {
    const file = setup();
    mkdirSync(`${file}.lock`);
    const before = read(file);
    const started = Date.now();
    const result = editConfigFile(places(), file, addGithub);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.changed).toBe(false);
    expect(result.skipped).toContain("is locked by another program");
    expect(read(file)).toBe(before);
    expect(existsSync(`${file}.lock`)).toBe(true);
  });

  it("breaks a stale lock, and releases its own", () => {
    const file = setup();
    mkdirSync(`${file}.lock`);
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${file}.lock`, old, old);
    expect(editConfigFile(places(), file, addGithub)).toEqual({ changed: true });
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it("holds the lock while it edits", () => {
    const file = setup();
    let held = false;
    editConfigFile(places(), file, addGithub, { step: () => (held = existsSync(`${file}.lock`)) });
    expect(held).toBe(true);
    expect(lockFile(file)).toBeTypeOf("function");
    expect(lockFile(file)).toBeUndefined();
  });

  it("writes nothing in a dry run, and takes no lock", () => {
    const file = setup();
    mkdirSync(`${file}.lock`);
    const before = read(file);
    expect(editConfigFile(places(), file, addGithub, { dryRun: true })).toEqual({ changed: true });
    expect(read(file)).toBe(before);
  });

  it("reports a file that does not parse, writing nothing", () => {
    const file = setup(`{ "a": `);
    const result = editConfigFile(places(), file, addGithub);
    expect(result.changed).toBe(false);
    expect(result.error).toContain("is not valid JSON");
    expect(read(file)).toBe(`{ "a": `);
    expect(readConfigFile(file).error).toContain("is not valid JSON");
    expect(readConfigFile(join(tempDir(), "none.json"))).toEqual({});
  });

  it("reads a .jsonc file as JSONC", () => {
    const dir = tempDir();
    const file = join(dir, "opencode.jsonc");
    writeFileSync(file, `{\n  // c\n  "mcp": {},\n}\n`);
    expect(readConfigFile(file).root).toEqual({ mcp: {} });
    expect(editConfigFile(places(), file, () => [{ path: ["mcp", "x"], value: 1 }])).toEqual({
      changed: true,
    });
    expect(read(file)).toBe(`{\n  // c\n  "mcp": {\n    "x": 1\n  },\n}\n`);
  });

  it.skipIf(isWindows)("edits a linked file through the link", () => {
    const file = setup();
    const link = join(tempDir(), ".claude.json");
    symlinkSync(file, link);
    expect(editConfigFile(places(), link, addGithub)).toEqual({ changed: true });
    expect(JSON.parse(read(file)).mcpServers).toEqual({ github: server });
    rmSync(file);
    expect(editConfigFile(places(), link, addGithub, { create: true }).error).toContain(
      "does not exist",
    );
  });
});
