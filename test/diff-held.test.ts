// `diffPending` puts the skills a source holds through one git process. Each patch has to stay the
// bytes `diffSkill` prints for that skill alone, whatever the skills and git's configuration hold.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { Places } from "skillrc/io";
import { diffPending, diffSkill, type Plan } from "skillrc/sync";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type Files = Record<string, string | Buffer>;

let root: string;
let places: Places;
let plan: Plan;
let config: string;

const store = (side: "live" | "upstream", name: string, file = "") =>
  join(places.state, "store", "v", side, name, file);

function write(file: string, content: string | Buffer) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** Records `skills` as held, each with the files of its copy in use and of its update. */
function hold(skills: Record<string, [live: Files, upstream: Files]>) {
  for (const [name, [live, upstream]] of Object.entries(skills)) {
    for (const [file, content] of Object.entries(live)) write(store("live", name, file), content);
    for (const [file, content] of Object.entries(upstream))
      write(store("upstream", name, file), content);
  }
  const pending = Object.fromEntries(
    Object.keys(skills).map((name) => [name, { reason: "edited", since: "2026-01-01" }]),
  );
  write(
    join(places.state, "state.json"),
    JSON.stringify({
      version: 1,
      skills: {},
      sources: { v: { kind: "git", skills: {}, pending } },
    }),
  );
  return Object.keys(skills).sort();
}

async function oneByOne(names: readonly string[]) {
  let patch = "";
  for (const name of names) patch += await diffSkill(places, plan, name);
  return patch;
}

/** Expects the same bytes both ways, and returns them. */
async function expectSame(names: readonly string[]) {
  const together = await diffPending(places, plan);
  expect(together).toBe(await oneByOne(names));
  expect(together).not.toBe("");
  return together;
}

const failure = (run: Promise<string>) =>
  run.then(
    () => undefined,
    (error: unknown) => String(error),
  );

/** Puts a git first on PATH that logs its arguments, and returns the diffs run so far. */
function countDiffs(before = "") {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const log = join(root, "git.log");
  write(
    join(root, "bin", "git"),
    `#!/bin/sh\necho "$@" >> '${log}'\n${before}\nexec '${real}' "$@"\n`,
  );
  chmodSync(join(root, "bin", "git"), 0o755);
  vi.stubEnv("PATH", [join(root, "bin"), process.env.PATH ?? ""].join(delimiter));
  return () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.includes("--no-index"));
}

const edited = (name: string): [Files, Files] => [
  { "SKILL.md": `${name}\nmine\nend\n` },
  { "SKILL.md": `${name}\ntheirs\nend\n` },
];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "diff-held-")));
  config = join(root, "gitconfig");
  write(config, "");
  mkdirSync(join(root, "tmp"));
  for (const key of Object.keys(process.env))
    if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    HOME: root,
    XDG_CONFIG_HOME: join(root, ".config"),
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: root,
    TMPDIR: join(root, "tmp"),
  }))
    vi.stubEnv(key, value);
  places = Object.freeze({
    program: "toolkit",
    state: join(root, "state"),
    config: join(root, "config"),
  });
  const file = join(root, "plan.json");
  const sources: Plan["sources"] = [
    { kind: "git", id: "v", git: "https://example.com/v.git", update: "auto", origin: file },
  ];
  plan = { root: { file, agents: [], sources, forks: {}, hooks: [] }, sources, warnings: [] };
});

afterEach(() => {
  // The scratch folders are gone, whichever way the diff went.
  expect(existsSync(join(root, "tmp")) && readdirSync(join(root, "tmp"))).toEqual([]);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("diffPending", () => {
  it("keeps the order and the bytes of names, contents and file kinds", async () => {
    const names = hold({
      b: edited("b"),
      a: edited("a"),
      "a-b": edited("a-b"),
      "a.b": edited("a.b"),
      A1: edited("A1"),
      é: edited("é"),
      "with space": edited("with space"),
      // UTF-16 sorts the emoji before U+FF5E, UTF-8 after it.
      "\u{1F600}": edited("emoji"),
      "～": edited("tilde"),
      nested: [
        { "x/SKILL.md": "1\n", "y/SKILL.md": "1\n", "x.md": "1\n", "x-1": "1\n" },
        { "x/SKILL.md": "2\n", "y/SKILL.md": "2\n", "x.md": "2\n", "x-1": "2\n" },
      ],
      odd: [
        { "é ü.md": "1\n", "-dash": "1\n", " lead": "1\n", ".git/config": "1\n", empty: "" },
        { "é ü.md": "2\n", "-dash": "2\n", " lead": "2\n", ".git/config": "2\n", empty: "x" },
      ],
      bytes: [
        { bin: Buffer.from([0, 1, 2]), latin: Buffer.from([0x61, 0xe9]), crlf: "a\r\nb" },
        { bin: Buffer.from([0, 1, 3]), latin: Buffer.from([0x62, 0xe9]), crlf: "a\nb\n" },
      ],
      same: [{ "SKILL.md": "same\n" }, { "SKILL.md": "same\n" }],
      attributes: [
        { ".gitattributes": "*.md -diff\n", "SKILL.md": "1\n" },
        { ".gitattributes": "*.md -diff\n", "SKILL.md": "2\n" },
      ],
    });
    const patch = await expectSame(names);
    expect(patch).toContain("Binary files local/bytes/bin and upstream/bytes/bin differ");
  });

  it.skipIf(process.platform === "win32")(
    "keeps quoted names, executable bits, links and linked skill folders",
    async () => {
      const names = hold({
        a: edited("a"),
        mode: [
          { "run.sh": "x\n", both: "1\n" },
          { "run.sh": "x\n", both: "2\n" },
        ],
        quoted: [
          { 'q"uote': "1\n", "t\tab": "1\n", "new\nline": "1\n", "back\\slash": "1\n" },
          { 'q"uote': "2\n", "t\tab": "2\n", "new\nline": "2\n", "back\\slash": "2\n" },
        ],
        links: [{ kind: "text\n" }, {}],
        linked: [{}, { "SKILL.md": "2\n" }],
        z: edited("z"),
      });
      chmodSync(store("upstream", "mode", "run.sh"), 0o755);
      chmodSync(store("upstream", "mode", "both"), 0o755);
      mkdirSync(store("upstream", "links"), { recursive: true });
      symlinkSync("elsewhere", store("upstream", "links", "kind"));
      symlinkSync("one", store("live", "links", "target"));
      symlinkSync("two", store("upstream", "links", "target"));
      write(join(root, "outside", "SKILL.md"), "1\n");
      symlinkSync(join(root, "outside"), store("live", "linked").replace(/[/\\]$/, ""));
      const patch = await expectSame(names);
      expect(patch).toContain("old mode 100644\nnew mode 100755");
      expect(patch).toContain("new file mode 120000");
    },
  );

  it.each(["", "[diff]\n\trenames = copies\n"])(
    "finds renames inside a skill and never across two (%j)",
    async (text) => {
      write(config, text);
      const moved = "line of a moved file\n".repeat(20);
      const names = hold({
        a: [{ "SKILL.md": "1\n", "gone.md": moved }, { "SKILL.md": "2\n" }],
        b: [{ "SKILL.md": "1\n" }, { "SKILL.md": "2\n", "new.md": moved }],
        c: [{ "old.md": moved }, { "renamed.md": moved }],
        d: [{ "keep.md": moved }, { "keep.md": `${moved}more\n` }],
        e: [{ "SKILL.md": "1\n" }, {}],
      });
      const patch = await expectSame(names);
      expect(patch.match(/^rename from .*$/gm)).toEqual(["rename from local/c/old.md"]);
    },
  );

  it("follows git's diff settings, those that look at other files included", async () => {
    write(join(root, "order"), "*.txt\n*.md\n");
    const names = hold(
      Object.fromEntries(
        ["a", "b", "c"].map((name) => [
          name,
          [
            { "SKILL.md": "1\n\n\n\n2\n", "z.txt": "1\n" },
            { "SKILL.md": "1\n\n\n\n3\n", "z.txt": "2\n" },
          ] satisfies [Files, Files],
        ]),
      ),
    );
    for (const text of [
      "[diff]\n\tcontext = 1\n\tmnemonicPrefix = true\n\talgorithm = histogram\n",
      "[core]\n\tautocrlf = true\n",
      `[diff]\n\torderFile = ${join(root, "order").replaceAll("\\", "/")}\n`,
    ]) {
      write(config, text);
      await expectSame(names);
    }
    if (process.platform === "win32") return;
    write(join(root, "ext"), '#!/bin/sh\necho "$1 $GIT_DIFF_PATH_COUNTER/$GIT_DIFF_PATH_TOTAL"\n');
    chmodSync(join(root, "ext"), 0o755);
    write(config, `[diff]\n\texternal = ${join(root, "ext")}\n`);
    expect(await expectSame(names)).toContain("local/c/z.txt 2/2");
    write(config, "");
    vi.stubEnv("GIT_EXTERNAL_DIFF", join(root, "ext"));
    expect(await expectSame(names)).toContain("local/c/z.txt 2/2");
  });

  it.skipIf(process.platform === "win32")(
    "runs git once for skills with the same files",
    async () => {
      const diffs = countDiffs();
      hold({ a: edited("a"), b: edited("b"), c: edited("c") });
      await diffPending(places, plan);
      expect(diffs()).toHaveLength(1);
    },
  );

  it.skipIf(process.platform === "win32")("splits skills too large for one process", async () => {
    const big = (last: string) => ({
      "big.txt": `${"0123456789abcde\n".repeat(300_000)}${last}\n`,
    });
    const diffs = countDiffs();
    const names = hold({ a: [big("1"), big("2")], b: [big("1"), big("2")], c: edited("c") });
    const patch = await diffPending(places, plan);
    expect(diffs()).toHaveLength(2);
    expect(patch).toBe(await oneByOne(names));
  });

  it.skipIf(process.platform === "win32")(
    "keeps every patch when git reads nothing from the shared run",
    async () => {
      const diffs = countDiffs('case "$*" in *"-- local upstream") exit 1;; esac');
      const names = hold({ a: edited("a"), b: edited("b") });
      const patch = await diffPending(places, plan);
      expect(diffs()).toHaveLength(3);
      expect(patch).toBe(await oneByOne(names));
    },
  );

  it.skipIf(process.platform === "win32")(
    "retries a partial patch after a read error",
    async () => {
      countDiffs('case "$*" in *"-- local upstream") echo partial; echo error >&2; exit 1;; esac');
      await expectSame(hold({ a: edited("a"), b: edited("b") }));
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails with the error of the skill git fails on",
    async () => {
      write(join(root, "attributes"), "*/b/*.md filter=broken\n");
      write(
        config,
        `[core]\n\tattributesFile = ${join(root, "attributes")}\n[filter "broken"]\n\tclean = false\n\trequired = true\n`,
      );
      hold({ a: edited("a"), b: edited("b"), c: edited("c") });
      const error = await failure(diffPending(places, plan));
      expect(error).toContain("local/b upstream/b");
      expect(error).toBe(await failure(diffSkill(places, plan, "b")));
    },
  );
});
