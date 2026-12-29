// A sync's merge of MCP servers into a TOML config: every kind of edit in one pass, the shapes a
// user may have written, and one parse of the file however many servers there are.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Places } from "skillrc/io";
import { loadState, sync, type SyncHost } from "skillrc/sync";
import type * as SmolToml from "smol-toml";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

let root: string;
let places: Places;
let config: string;
let definitions: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-toml-sync-")));
  const home = join(root, "home");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  places = Object.freeze({
    program: "toolkit",
    state: join(root, "state"),
    config: join(root, "config"),
  });
  config = join(home, ".codex", "config.toml");
  definitions = join(root, "team", "mcp.json");
  for (const folder of [join(home, ".codex", "skills"), dirname(definitions)])
    mkdirSync(folder, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** Defines each server as the command given. */
const define = (servers: Record<string, string>) =>
  writeFileSync(
    definitions,
    JSON.stringify({
      mcpServers: Object.fromEntries(
        Object.entries(servers).map(([name, command]) => [name, { command }]),
      ),
    }),
  );

const server = (name: string, command: string) => `[mcp_servers.${name}]\ncommand = "${command}"\n`;

const id = (name: string) => `mcp/codex/${name}`;

async function run() {
  const folder = dirname(config);
  const planFile = join(root, "plan.json");
  const sources = [
    {
      kind: "local" as const,
      id: "team",
      local: dirname(definitions),
      adopt: false,
      update: "auto" as const,
      origin: planFile,
      files: { mcp: { "*": "mcp.json" } },
    },
  ];
  const host: SyncHost = {
    load: async () => ({
      plan: {
        root: { file: planFile, agents: ["codex"], sources, forks: {}, hooks: [] },
        sources,
        warnings: [],
      },
      name: planFile,
    }),
    targets: async () => [{ dir: join(folder, "skills"), agents: ["codex"] }],
    formerTargets: () => [],
    kinds: {
      codex: {
        home: () => folder,
        mcp: { format: "toml", key: ["mcp_servers"], file: () => config },
      },
    },
    command: "toolkit",
    version: "9.9.9",
  };
  const report = await sync(places, host);
  return {
    report,
    entries: report.entries!,
    text: readFileSync(config, "utf8"),
    records: Object.keys(loadState(places).entries ?? {}).sort(),
  };
}

it("adds, updates, prunes, holds and adopts servers of one file in one sync", async () => {
  const user = `# mine\nmodel = "x"\n\n[projects."/work/a.b"]\ntrust_level = "trusted"\n`;
  const first = { keep: "k", update: "u1", prune: "p", hold: "h", lost: "l" };
  define(first);
  writeFileSync(config, user);
  expect((await run()).entries.added).toEqual(Object.keys(first).map(id).sort());

  const table = (name: string, command: string) => `\n${server(name, command)}`;
  const written = readFileSync(config, "utf8");
  expect(written).toBe(
    user +
      Object.entries(first)
        .map(([name, command]) => table(name, command))
        .join(""),
  );
  // `"keep.x"` is a server of its own, and `"adopt"` is `adopt` under another spelling.
  const foreign = table(`"keep.x"`, "dotted") + table("mine", "own") + table(`"adopt"`, "a");
  writeFileSync(
    config,
    written.replace(`"h"`, `"by hand"`).replace(table("lost", "l"), "") + foreign,
  );
  define({
    keep: "k",
    update: "u2",
    hold: "h2",
    lost: "l",
    mine: "team",
    adopt: "a",
    constructor: "c",
  });

  const { report, entries, text, records } = await run();
  expect(report.errors).toEqual([]);
  expect(entries).toMatchObject({
    added: [id("constructor"), id("lost")],
    updated: [id("update")],
    removed: [id("prune")],
    adopted: [id("adopt")],
    held: [{ id: id("hold"), file: config }],
    foreign: [{ id: id("mine"), file: config }],
  });
  expect(text).toBe(
    user +
      table("keep", "k") +
      table("update", "u2") +
      table("hold", "by hand") +
      foreign +
      table("lost", "l") +
      table("constructor", "c"),
  );
  expect(records).toEqual(["adopt", "constructor", "hold", "keep", "lost", "update"].map(id));
});

it.each([
  ["a scalar", "mcp_servers = 3\n", "mcp_servers is written inline"],
  ["a list", "mcp_servers = [1]\n", "mcp_servers is written inline"],
  ["an array of tables", `[[mcp_servers]]\nother = 1\n`, "is an array of tables"],
])("leaves the file and records nothing when mcp_servers is %s", async (_, text, problem) => {
  define({ one: "1", two: "2" });
  writeFileSync(config, text);
  const result = await run();
  expect(result.report.errors).toHaveLength(2);
  for (const error of result.report.errors) expect(error).toContain(problem);
  expect(result.text).toBe(text);
  expect(result.records).toEqual([]);
});

it.each([
  ["an inline table", `mcp_servers = { one = { command = "1" }, two = { command = "own" } }\n`],
  ["dotted keys", `mcp_servers.one.command = "1"\nmcp_servers.two.command = "own"\n`],
  ["a scalar entry", `[mcp_servers]\ntwo = 2\none = { command = "1" }\n`],
])("compares servers written as %s", async (_, text) => {
  define({ one: "1", two: "2" });
  writeFileSync(config, text);
  const result = await run();
  expect(result.report.errors).toEqual([]);
  expect(result.entries).toMatchObject({
    added: [],
    adopted: [id("one")],
    foreign: [{ id: id("two"), file: config }],
  });
  expect(result.text).toBe(text);
  expect(result.records).toEqual([id("one")]);
});

it("keeps the records of a file that does not parse, and reads it again on the next sync", async () => {
  define({ one: "1", two: "2" });
  writeFileSync(config, "");
  const { text, records } = await run();

  writeFileSync(config, `model = \n${text}`);
  const broken = await run();
  expect(broken.report.errors).toEqual([expect.stringMatching(/is not valid TOML: .* at line 1/)]);
  expect(broken.text).toBe(`model = \n${text}`);
  expect(broken.records).toEqual(records);

  writeFileSync(config, text.replace(`"2"`, `"by hand"`));
  const fixed = await run();
  expect(fixed.report.errors).toEqual([]);
  expect(fixed.entries).toMatchObject({ added: [], held: [{ id: id("two"), file: config }] });
});

it.each([1, 100])("parses the file once when none of its %i servers changed", async (count) => {
  const servers = Object.fromEntries(Array.from({ length: count }, (_, i) => [`s${i}`, `c${i}`]));
  define(servers);
  const text = Object.entries(servers)
    .map(([name, command]) => server(name, command))
    .join("\n");
  writeFileSync(config, text);
  expect((await run()).entries.adopted).toHaveLength(count);

  // SAFETY: the build loads smol-toml with `require`, so this is the module object it calls.
  const toml = createRequire(import.meta.url)("smol-toml") as typeof SmolToml;
  const parse = vi.spyOn(toml, "parse");
  const again = await run();
  expect(again.entries).toMatchObject({ total: count, added: [], updated: [], held: [] });
  expect(again.text).toBe(text);
  expect(parse).toHaveBeenCalledTimes(1);
});

it("adds the other servers and reports a refused server once", async () => {
  writeFileSync(config, 'model = "o3"\n');
  // TOML cannot represent half of a surrogate pair.
  define({ a: "a", bad: "\ud800", c: "c" });
  const { text, entries, report, records } = await run();
  expect(text).toBe(`model = "o3"\n\n${server("a", "a")}\n${server("c", "c")}`);
  expect(entries.added).toEqual([id("a"), id("c")]);
  expect(report.errors).toEqual([expect.stringContaining("mcp/codex/bad was left as it is")]);
  expect(records).toEqual([id("a"), id("c")]);
});

it("checks all changed servers in one reparse", async () => {
  writeFileSync(config, 'model = "o3"\n');
  const toml = createRequire(import.meta.url)("smol-toml") as typeof SmolToml;
  const parse = vi.spyOn(toml, "parse");
  const parses = async (servers: Record<string, string>) => {
    define(servers);
    parse.mockClear();
    const { entries } = await run();
    expect(parse).toHaveBeenCalledTimes(2);
    return entries;
  };
  expect((await parses({ a: "a", b: "b", c: "c" })).added).toEqual([id("a"), id("b"), id("c")]);
  expect(await parses({ a: "a2", b: "b2", d: "d" })).toMatchObject({
    added: [id("d")],
    updated: [id("a"), id("b")],
    removed: [id("c")],
  });
  expect((await parses({})).removed).toEqual([id("a"), id("b"), id("d")]);
});
