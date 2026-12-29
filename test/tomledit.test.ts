import { parse } from "smol-toml";
import { describe, expect, it } from "vite-plus/test";
import { read, readTomlTable, setTomlTable, setTomlTables } from "../src/io/tomledit.ts";
import { places } from "./places.ts";

// Shaped like ~/.codex/config.toml: comments, other tables, an array of tables, a multi-line array.
const codex = `# Codex config
model = "gpt-5" # the model
approval_policy = "on-request"

[features]
web_search = true

# my own server
[mcp_servers.mine]
command = "my-server"
args = [
  "--flag", # why
  "x",
]

[mcp_servers.mine.env]
HOME_DIR = "/home/u"

[mcp_servers.github]
command = "npx"
args = ["-y", "old"]

[mcp_servers.github.env]
TOKEN = "x"

# profiles below
[[profiles.list]]
name = "a"

[projects."/home/u/app"]
trust_level = "trusted"
`;

const github = { command: "npx", args: ["-y", "github-mcp"], env_vars: ["GITHUB_TOKEN"] };

const set = (text: string, name: string, value?: unknown) => {
  const result = setTomlTable(places(), text, "mcp_servers", name, value);
  if (!("text" in result)) throw new Error(result.refused);
  return result.text;
};

describe("setTomlTable", () => {
  it("replaces an entry's blocks, subtables included, and leaves unrelated bytes identical", () => {
    const out = set(codex, "github", github);
    const before = codex.slice(0, codex.indexOf("[mcp_servers.github]"));
    const after = codex.slice(codex.indexOf("\n# profiles below"));
    expect(out).toBe(
      `${before}[mcp_servers.github]\ncommand = "npx"\nargs = [ "-y", "github-mcp" ]\nenv_vars = [ "GITHUB_TOKEN" ]\n${after}`,
    );
    expect(readTomlTable(out, "mcp_servers", "github")).toEqual(github);
    expect(readTomlTable(out, "mcp_servers", "mine")).toEqual(
      readTomlTable(codex, "mcp_servers", "mine"),
    );
  });

  it("reads back and removes a prototype name beside another server", () => {
    const out = set(codex, "constructor", github);
    expect(readTomlTable(out, "mcp_servers", "constructor")).toEqual(github);
    const removed = set(out, "constructor");
    expect(readTomlTable(removed, "mcp_servers", "constructor")).toBeUndefined();
    expect(removed).toBe(codex);
  });

  it("writes a nested table as a header-form subtable", () => {
    const out = set(codex, "github", { command: "npx", env: { A: "1" } });
    expect(out).toContain(
      `[mcp_servers.github]\ncommand = "npx"\n\n[mcp_servers.github.env]\nA = "1"\n`,
    );
    expect(out.endsWith(codex.slice(codex.indexOf("\n# profiles below")))).toBe(true);
  });

  it("removes an entry with its subtables and one blank line, keeping comments around it", () => {
    const out = set(codex, "github");
    expect(out).toBe(
      codex.replace(
        `[mcp_servers.github]\ncommand = "npx"\nargs = ["-y", "old"]\n\n[mcp_servers.github.env]\nTOKEN = "x"\n\n`,
        "",
      ),
    );
    expect(set(out, "github")).toBe(out);
  });

  it("appends a new entry after the last mcp_servers table, and removing it gives the file back", () => {
    const out = set(codex, "new one", github);
    expect(out).toBe(
      codex.replace(
        `TOKEN = "x"\n`,
        `TOKEN = "x"\n\n[mcp_servers."new one"]\ncommand = "npx"\nargs = [ "-y", "github-mcp" ]\nenv_vars = [ "GITHUB_TOKEN" ]\n`,
      ),
    );
    expect(set(out, "new one")).toBe(codex);
  });

  it("appends at the end of a file without mcp_servers, keeping comments and other tables", () => {
    const text = `# top\nmodel = "o3"\n\n[tui]\nnotifications = true # ping`;
    const out = set(text, "github", { command: "npx" });
    expect(out).toBe(`${text}\n\n[mcp_servers.github]\ncommand = "npx"\n`);
    expect(set(out, "github")).toBe(`${text}\n`);
    expect(set(`${text}\n`, "github", { command: "npx" })).toBe(out);
    expect(set("", "github", { command: "npx" })).toBe(`[mcp_servers.github]\ncommand = "npx"\n`);
  });

  it("keeps CRLF line endings", () => {
    const text = `model = "o3"\r\n\r\n[mcp_servers.a]\r\ncommand = "a"\r\n`;
    expect(set(text, "a", { command: "b" })).toBe(
      `model = "o3"\r\n\r\n[mcp_servers.a]\r\ncommand = "b"\r\n`,
    );
  });

  it("does not take a server whose name only starts the same, or a quoted header, for another", () => {
    const text = `[mcp_servers.git]\ncommand = "a"\n\n[mcp_servers."github"]\ncommand = "b"\n`;
    expect(set(text, "github", { command: "c" })).toBe(
      `[mcp_servers.git]\ncommand = "a"\n\n[mcp_servers.github]\ncommand = "c"\n`,
    );
  });

  it("reads strings that look like headers or comments as strings", () => {
    const text = `[mcp_servers.a]\ncommand = "a"\nnote = """\n[mcp_servers.b]\n# not a comment\n"""\n\n[mcp_servers.b]\ncommand = 'b # c'\n`;
    const out = set(text, "b", { command: "z" });
    expect(out).toBe(text.replace(`command = 'b # c'`, `command = "z"`));
  });

  it("refuses an inline definition", () => {
    for (const text of [
      `mcp_servers = { github = { command = "npx" } }\n`,
      `[mcp_servers]\ngithub = { command = "npx" }\n`,
      `mcp_servers.github = { command = "npx" }\n`,
    ]) {
      const result = setTomlTable(places(), text, "mcp_servers", "github", github);
      expect(result).toEqual({ refused: expect.stringMatching(/inline/) });
    }
  });

  it("refuses an inline mcp_servers even for another server's name", () => {
    expect(setTomlTable(places(), `mcp_servers = {}\n`, "mcp_servers", "x", github)).toEqual({
      refused: "mcp_servers is written inline",
    });
  });

  it("refuses a dotted-key definition", () => {
    for (const text of [
      `mcp_servers.github.command = "npx"\n`,
      `[mcp_servers]\ngithub.command = "npx"\n`,
    ]) {
      const result = setTomlTable(places(), text, "mcp_servers", "github", github);
      expect(result).toEqual({ refused: expect.stringMatching(/dotted keys/) });
    }
  });

  it("edits a table whose own pairs use dotted keys", () => {
    const text = `[mcp_servers.github]\ncommand = "npx"\nenv.A = "1"\n`;
    expect(set(text, "github", { command: "b" })).toBe(`[mcp_servers.github]\ncommand = "b"\n`);
  });

  it("refuses an array of tables, a document that does not parse, and a non-table value", () => {
    expect(setTomlTable(places(), `[[mcp_servers]]\nx = 1\n`, "mcp_servers", "x", github)).toEqual({
      refused: expect.stringMatching(/array of tables/),
    });
    expect(setTomlTable(places(), `a = \n`, "mcp_servers", "x", github)).toEqual({
      refused: expect.stringMatching(/not TOML fleetrc can edit/),
    });
    expect(setTomlTable(places(), ``, "mcp_servers", "x", "str")).toEqual({
      refused: "mcp_servers.x must be a table",
    });
  });

  it("says where a document fails to parse without quoting its lines", () => {
    const broken = `api_key = "sk-secret"\nb = = 1\n`;
    expect(() => readTomlTable(broken, "mcp_servers", "x")).toThrow(/at line 2, column \d+$/);
    expect(() => readTomlTable(broken, "mcp_servers", "x")).not.toThrow(/sk-secret/);
    expect(setTomlTable(places(), broken, "mcp_servers", "x", github)).toEqual({
      refused: expect.not.stringMatching(/sk-secret/),
    });
  });

  it("replaces an entry whose subtable comes before it, removing the subtable", () => {
    // A subtable defined before its parent is valid TOML; replacing both leaves the result as asked.
    const text = `[mcp_servers.a.env]\nA = "1"\n\n[other]\nx = 1\n\n[mcp_servers.a]\ncommand = "a"\n`;
    const out = set(text, "a", { command: "b" });
    expect(out).toBe(`[mcp_servers.a]\ncommand = "b"\n\n[other]\nx = 1\n`);
    expect(parse(out)).toEqual({ mcp_servers: { a: { command: "b" } }, other: { x: 1 } });
  });

  it("is generic over the table key, for Grok's config", () => {
    const grok = `[cli]\ntheme = "dark"\n\n[mcp_servers.executor]\nurl = "http://x"\n`;
    const out = setTomlTable(places(), grok, "mcp_servers", "executor", { url: "http://y" });
    expect(out).toEqual({
      text: `[cli]\ntheme = "dark"\n\n[mcp_servers.executor]\nurl = "http://y"\n`,
    });
    expect(setTomlTable(places(), grok, "other_servers", "a", { url: "u" })).toEqual({
      text: `${grok}\n[other_servers.a]\nurl = "u"\n`,
    });
  });
});

describe("setTomlTables", () => {
  const setAll = (text: string, edits: [string, unknown][], table = "mcp_servers") =>
    setTomlTables(places(), text, read(text), table, edits);

  /** What `setTomlTable` gives when it makes the edits one by one. */
  const oneByOne = (text: string, edits: [string, unknown][]) => {
    const refused = new Map<string, string>();
    for (const [name, value] of edits) {
      const result = setTomlTable(places(), text, "mcp_servers", name, value);
      if ("text" in result) text = result.text;
      else refused.set(name, result.refused);
    }
    return { text, refused };
  };

  // Not in the order an object would list them: it puts "2" before "10", and both first.
  const entries: [string, unknown][] = [
    ["new one", github],
    ["10", { command: "npx", env: { A: "x\r\ny", "k k": "z" } }],
    ["2", {}],
    ["__proto__", { url: "http://x", http_headers: {} }],
    ["constructor", { command: "é", list: [{ a: 1 }, { b: [1, 2] }] }],
    ['q"t.d', { command: "npx" }],
  ];

  it.each([
    ["an empty file", ""],
    ["servers followed by other tables", codex],
    ["no servers and no last line break", `model = "o3"\n\n[tui]\nnotifications = true # ping`],
    ["a blank last line", `model = "o3"\n\n`],
    ["CRLF", `model = "o3"\r\n\r\n[mcp_servers.a]\r\ncommand = "a"\r\n# tail\r\n`],
    ["an empty [mcp_servers]", `[mcp_servers]\n\n[tui]\nx = 1\n`],
    ["a server with dotted keys", `[mcp_servers]\nmine.command = "a"`],
  ])("adds, updates and removes as one edit per entry does in %s", (_case, text) => {
    const added = setAll(text, entries);
    expect(added).toEqual(oneByOne(text, entries));
    const mixed: [string, unknown][] = [
      ["2", undefined],
      ["mine", { command: "m" }],
      ["new one", { url: "u" }],
      ["absent", undefined],
      ["a", undefined],
      ["late", github],
      ["__proto__", undefined],
      ["github", undefined],
    ];
    expect(setAll(added!.text, mixed)).toEqual(oneByOne(added!.text, mixed));
    const removals = entries.map(([name]): [string, unknown] => [name, undefined]);
    expect(setAll(added!.text, removals)).toEqual(oneByOne(added!.text, removals));
  });

  it("removes blocks that a user's tables, comments and blank lines separate", () => {
    const text = `\n[mcp_servers.a.env]\nA = "1"\n\n\n[mcp_servers.b]\ncommand = "b"\n\n# note\n\n[mcp_servers.a]\ncommand = "a" # why\n\n[mcp_servers.c]\n\n[tui]\nx = 1\n\n[mcp_servers.b.env]\nB = "1"`;
    const names = ["a", "b", "c"];
    for (const first of names)
      for (const value of [undefined, github]) {
        const edits = [first, ...names.filter((name) => name !== first)].map(
          (name, i): [string, unknown] => [name, i === 1 ? value : undefined],
        );
        expect(setAll(text, edits)).toEqual(oneByOne(text, edits));
      }
  });

  it("refuses only the entries that have no table of their own", () => {
    const text = `[mcp_servers]\nin = { command = "i" }\ndot.command = "d"\n\n[mcp_servers.a]\ncommand = "a"\n\n[[mcp_servers.list]]\nx = 1\n`;
    const edits: [string, unknown][] = [
      ["in", github],
      ["a", github],
      ["list", undefined],
      ["dot", undefined],
      ["b", github],
    ];
    const result = setAll(text, edits);
    expect(result).toEqual(oneByOne(text, edits));
    expect([...result!.refused.keys()]).toEqual(["in", "list", "dot"]);
  });

  it("gives nothing when an entry would not read back as written", () => {
    const fine: [string, unknown] = ["fine", github];
    expect(setAll("", [fine, ["lone", { command: "\ud800" }]])).toBeUndefined();
    expect(setAll("", [fine, ["text", "str"]])).toBeUndefined();
    expect(setAll("", [fine, ["null", { command: [null] }]])).toBeUndefined();
    expect(setAll("", [fine], "a.b")).toBeUndefined();
  });
});
