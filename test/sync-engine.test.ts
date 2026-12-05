// The sync engine on its own, through its barrel: a hand-built Plan and a SyncHost of a program
// that is not fleetrc. Every folder it touches, HOME and git's config included, is a temp one.
import { execFileSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import type { Places } from "skillrc/io";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  type ForkChange,
  forkSkill,
  type GitSource,
  type Hook,
  type LocalSource,
  mergeSkill,
  type Plan,
  type PlanEdit,
  type Source,
  sync,
  type SyncHost,
  withSyncLock,
} from "skillrc/sync";
import { type Routes, serveIndexV2 } from "./index-fixture.ts";

const PROGRAM = "toolkit";

let root: string;
let home: string;
let places: Places;
let target: string;
let planFile: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sync-engine-")));
  home = join(root, "home");
  target = join(home, ".fake", "skills");
  mkdirSync(target, { recursive: true });
  // ssh is never run; one that fails stands in for it all the same.
  const bin = join(root, "bin");
  mkdirSync(bin);
  if (process.platform !== "win32") {
    writeFileSync(join(bin, "ssh"), "#!/bin/sh\nexit 255\n");
    chmodSync(join(bin, "ssh"), 0o755);
  }
  const gitConfig = join(root, "gitconfig");
  writeFileSync(
    gitConfig,
    [
      "[user]\n\tname = toolkit test\n\temail = test@example.com",
      "[init]\n\tdefaultBranch = main",
      "[commit]\n\tgpgsign = false",
      "[core]\n\tautocrlf = false",
      '[protocol "file"]\n\tallow = always',
    ].join("\n") + "\n",
  );
  for (const key of Object.keys(process.env))
    if (key.startsWith("GIT_") || key.startsWith("TOOLKIT_")) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: root,
    DO_NOT_TRACK: "1",
    PATH: [bin, process.env.PATH ?? ""].join(delimiter),
  }))
    vi.stubEnv(key, value);
  places = Object.freeze({
    program: PROGRAM,
    state: join(root, "state"),
    config: join(root, "config"),
  });
  planFile = join(root, "plan", "plan.json");
  mkdirSync(dirname(planFile), { recursive: true });
  writeFileSync(planFile, "{}\n");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const skillMd = (name: string, ...lines: string[]) =>
  `---\nname: ${name}\ndescription: The ${name} skill\n---\n${lines.join("\n")}\n`;

function write(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A bare repository with one skill, and the working copy that pushes to it. */
function upstream(name: string, files: Record<string, string>) {
  const bare = join(root, "remotes", `${name}.git`);
  const work = join(root, "upstream", name);
  mkdirSync(bare, { recursive: true });
  git(bare, "init", "--quiet", "--bare");
  mkdirSync(work, { recursive: true });
  git(work, "init", "--quiet");
  for (const [file, text] of Object.entries(files)) write(join(work, file), text);
  git(work, "add", "-A");
  git(work, "commit", "--quiet", "-m", "init");
  git(work, "remote", "add", "origin", bare);
  git(work, "push", "--quiet", "-u", "origin", "main");
  return {
    url: bare,
    head: () => git(work, "rev-parse", "HEAD"),
    commit(changes: Record<string, string>) {
      for (const [file, text] of Object.entries(changes)) write(join(work, file), text);
      git(work, "add", "-A");
      git(work, "commit", "--quiet", "-m", "change");
      git(work, "push", "--quiet", "origin", "main");
    },
  };
}

const local = (id: string, folder: string, adopt = false): LocalSource => ({
  kind: "local",
  id,
  local: folder,
  skills: "skills/*",
  adopt,
  update: "auto",
  origin: planFile,
});

const vendored = (id: string, url: string, exclude?: string[]): GitSource => ({
  kind: "git",
  id,
  git: url,
  update: "auto",
  origin: planFile,
  ...(exclude ? { exclude } : {}),
});

function plan(sources: Source[], extra: { hooks?: Hook[]; forks?: Plan["root"]["forks"] } = {}) {
  return {
    root: {
      file: planFile,
      agents: ["fake"],
      sources,
      forks: extra.forks ?? {},
      hooks: extra.hooks ?? [],
    },
    sources,
    warnings: [],
  } satisfies Plan;
}

/** A host for one fake agent that reads skills from `target`. */
function host(current: () => Plan): SyncHost {
  return {
    load: async () => ({ plan: current(), name: planFile }),
    targets: async () => [{ dir: target, agents: ["fake"] }],
    formerTargets: () => [],
    kinds: { fake: { home: () => join(home, ".fake") } },
    command: PROGRAM,
    version: "9.9.9",
  };
}

/** What the target holds: each entry and where it leads. */
const contents = (dir: string) =>
  Object.fromEntries(readdirSync(dir).map((name) => [name, realpathSync(join(dir, name))]));

/** An editForks that records each change and each call on the PlanEdit it returns. */
function recorder() {
  const changes: ForkChange[] = [];
  const calls: string[] = [];
  const editForks = (change: ForkChange): PlanEdit => {
    changes.push(change);
    return {
      file: planFile,
      push: false,
      check: () => void calls.push("check"),
      save: () => void calls.push("save"),
    };
  };
  return { changes, calls, editForks };
}

describe("the sync engine under another program's name", () => {
  it("links a local folder's skill, names the program, and runs the plan's hooks", async () => {
    const folder = join(root, "mine");
    write(join(folder, "skills", "note", "SKILL.md"), skillMd("note", "note body"));
    const out = join(root, "hook-env.json");
    const record = `require('fs').writeFileSync(process.argv[1], JSON.stringify({ hook: process.env.TOOLKIT_HOOK, changed: process.env.TOOLKIT_CHANGED }))`;
    const current = plan([local("mine", folder)], {
      hooks: [
        { name: "notify", run: `"${process.execPath}" -e "${record}" "${out}"`, on: ["mine:**"] },
      ],
    });

    const report = await sync(
      places,
      host(() => current),
    );

    expect(report.ok, JSON.stringify(report.errors)).toBe(true);
    expect(report.program).toEqual({ name: PROGRAM, version: "9.9.9" });
    expect(report).not.toHaveProperty("fleetrc");
    expect(report.manifest).toBe(planFile);
    expect(report.skills.added).toEqual(["note"]);
    expect(realpathSync(join(target, "note"))).toBe(join(folder, "skills", "note"));
    expect(existsSync(join(places.state, "state.json"))).toBe(true);
    expect(existsSync(join(places.state, "last-run.json"))).toBe(true);
    expect(existsSync(join(target, ".toolkit-manifest.json"))).toBe(true);
    expect(readdirSync(target).filter((name) => /fleetrc|skillfleet/i.test(name))).toEqual([]);
    expect(report.hooks).toEqual([
      expect.objectContaining({ name: "notify", code: 0, matched: ["mine:skills/note/SKILL.md"] }),
    ]);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
      hook: "notify",
      changed: "mine:skills/note/SKILL.md",
    });
  });

  it.each([{ copy: false }, { copy: true }])(
    "reports a stale file link whose folder became a file, and keeps its record (copy: $copy)",
    async ({ copy }) => {
      const folder = join(root, "mine");
      write(join(folder, "skills", "note", "SKILL.md"), skillMd("note", "note body"));
      write(join(folder, "commands", "hello.md"), "hello\n");
      const commands = join(home, ".fake", "commands");
      const engine: SyncHost = {
        ...host(() => current),
        kinds: { fake: { home: () => join(home, ".fake"), commands: () => commands } },
      };
      let current = plan([
        { ...local("mine", folder), files: { commands: { fake: "commands/*" } } },
      ]);
      const first = await sync(places, engine, { copy });
      expect(first.ok, JSON.stringify(first.errors)).toBe(true);
      const link = join(commands, "hello.md");
      expect(existsSync(link)).toBe(true);

      rmSync(commands, { recursive: true });
      writeFileSync(commands, "not a folder\n");
      current = plan([local("mine", folder)]);
      const second = await sync(places, engine, { copy });

      expect(
        second.errors.some((error) => error.includes(join(".fake", "commands", "hello.md"))),
      ).toBe(true);
      const state = JSON.parse(readFileSync(join(places.state, "state.json"), "utf8"));
      expect(Object.keys(state.links ?? {})).toContain(link);
    },
  );

  it("keeps a skill in a former folder while the folder that replaced it has no usable copy", async () => {
    const folder = join(root, "mine");
    write(join(folder, "skills", "blocked", "SKILL.md"), skillMd("blocked", "blocked body"));
    write(join(folder, "skills", "moved", "SKILL.md"), skillMd("moved", "moved body"));
    const current = plan([local("mine", folder)]);
    const former = join(root, "former-skills");
    const before: SyncHost = {
      ...host(() => current),
      targets: async () => [{ dir: former, agents: ["fake"] }],
    };
    expect((await sync(places, before)).ok).toBe(true);
    expect(readdirSync(former).sort()).toEqual([".toolkit-manifest.json", "blocked", "moved"]);

    // A folder of the user's own sits where the skill would go, so the new folder cannot take it.
    mkdirSync(join(target, "blocked"), { recursive: true });
    const after: SyncHost = {
      ...host(() => current),
      formerTargets: () => [former],
      replacementTargets: () => new Map([[former, new Set([target])]]),
    };
    await sync(places, after);
    expect(existsSync(join(former, "blocked", "SKILL.md"))).toBe(true);
    expect(existsSync(join(former, "moved"))).toBe(false);
    expect(existsSync(join(target, "moved", "SKILL.md"))).toBe(true);

    rmSync(join(target, "blocked"), { recursive: true });
    const retried = await sync(places, after);
    expect(retried.ok, JSON.stringify(retried.errors)).toBe(true);
    expect(existsSync(join(target, "blocked", "SKILL.md"))).toBe(true);
    expect(existsSync(join(former, "blocked"))).toBe(false);
    expect(existsSync(join(former, ".toolkit-manifest.json"))).toBe(false);
  });

  it.each(["first", "second"])(
    "keeps a skill in a former folder named twice, with its replacement under the %s name",
    async (mapped) => {
      const folder = join(root, "mine");
      write(join(folder, "skills", "blocked", "SKILL.md"), skillMd("blocked", "blocked body"));
      const current = plan([local("mine", folder)]);
      const former = join(root, "old", "skills");
      const before: SyncHost = {
        ...host(() => current),
        targets: async () => [{ dir: former, agents: ["fake"] }],
      };
      expect((await sync(places, before)).ok).toBe(true);
      // A link in a parent folder gives the former folder a second path.
      symlinkSync(join(root, "old"), join(root, "linked"), "junction");
      const names = [former, join(root, "linked", "skills")];

      mkdirSync(join(target, "blocked"), { recursive: true });
      const after: SyncHost = {
        ...host(() => current),
        formerTargets: () => names,
        replacementTargets: () =>
          new Map([[names[mapped === "first" ? 0 : 1]!, new Set([target])]]),
      };
      await sync(places, after);
      expect(existsSync(join(former, "blocked", "SKILL.md"))).toBe(true);

      rmSync(join(target, "blocked"), { recursive: true });
      const retried = await sync(places, after);
      expect(retried.ok, JSON.stringify(retried.errors)).toBe(true);
      expect(existsSync(join(target, "blocked", "SKILL.md"))).toBe(true);
      expect(existsSync(join(former, "blocked"))).toBe(false);
    },
  );

  it.each(["dependent link", "interrupted rename"])(
    "keeps a former skill with a %s",
    async (scenario) => {
      const folder = join(root, "mine");
      write(join(folder, "skills", "note", "SKILL.md"), skillMd("note", "note body"));
      const current = plan([local("mine", folder)]);
      const former = join(root, "former-skills");
      const formerNote = join(former, "note");
      const nextNote = join(target, "note");
      const record = join(former, ".toolkit-manifest.json");
      expect(
        (
          await sync(places, {
            ...host(() => current),
            targets: async () => [{ dir: former, agents: ["fake"] }],
          })
        ).ok,
      ).toBe(true);

      mkdirSync(target, { recursive: true });
      if (scenario === "dependent link") {
        const intermediate = join(root, "alias");
        symlinkSync(former, intermediate, "junction");
        symlinkSync(join(intermediate, "note"), nextNote, "junction");
      } else {
        mkdirSync(nextNote);
        renameSync(formerNote, `${formerNote}.2147483647.rename`);
      }
      const after: SyncHost = {
        ...host(() => current),
        formerTargets: () => [former],
        replacementTargets: () => new Map([[former, new Set([target])]]),
      };
      await sync(places, after, { dryRun: true });
      expect(existsSync(formerNote)).toBe(scenario === "dependent link");
      await sync(places, after);
      expect(existsSync(join(formerNote, "SKILL.md"))).toBe(true);
      expect(existsSync(record)).toBe(true);

      rmSync(nextNote, { recursive: true });
      expect((await sync(places, after)).ok).toBe(true);
      expect(existsSync(join(nextNote, "SKILL.md"))).toBe(true);
      expect(existsSync(formerNote)).toBe(false);
      expect(existsSync(record)).toBe(false);
    },
  );

  it("keeps Cursor's working copy until the replacement has a regular SKILL.md", async () => {
    const folder = join(root, "mine");
    const source = join(folder, "skills", "note");
    const file = join(source, "SKILL.md");
    write(join(source, "body.md"), skillMd("note", "note body"));
    symlinkSync("body.md", file);
    const current = plan([local("mine", folder)]);
    const former = join(root, "former-skills");
    const before = {
      ...host(() => current),
      targets: async () => [{ dir: former, agents: ["cursor"] }],
    };
    await sync(places, before, { copy: true });
    const after = {
      ...host(() => current),
      targets: async () => [{ dir: target, agents: ["cursor", "codex"] }],
      formerTargets: () => [former],
      replacementTargets: () => new Map([[former, new Set([target])]]),
    };
    const preview = await sync(places, after, { dryRun: true });
    expect(preview.targets.find(({ dir }) => dir === former)?.removed).toEqual([]);
    await sync(places, after);
    expect(readFileSync(join(former, "note", "SKILL.md"), "utf8")).toContain("note body");
    await sync(places, after, { copy: true });
    expect(existsSync(join(former, "note"))).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "leaves a copy in a former folder it cannot write to, and removes it once it can",
    async () => {
      const folder = join(root, "mine");
      write(join(folder, "skills", "note", "SKILL.md"), skillMd("note", "note body"));
      const current = plan([local("mine", folder)]);
      const former = join(root, "former-skills");
      const record = join(former, ".toolkit-manifest.json");
      const before: SyncHost = {
        ...host(() => current),
        targets: async () => [{ dir: former, agents: ["fake"] }],
      };
      expect((await sync(places, before, { copy: true })).ok).toBe(true);
      const recorded = readFileSync(record, "utf8");
      const after: SyncHost = { ...host(() => current), formerTargets: () => [former] };

      chmodSync(former, 0o555);
      try {
        // A dry run says what the real run is about to say.
        const preview = await sync(places, after, { dryRun: true });
        expect(preview.ok).toBe(false);
        expect(JSON.stringify(preview.errors)).toContain(join("former-skills", "note"));
        expect(preview.targets.find(({ dir }) => dir === former)?.removed).toEqual([]);
        const blocked = await sync(places, after);
        expect(blocked.ok).toBe(false);
        expect(JSON.stringify(blocked.errors)).toContain("former-skills");
        // The copy's own folder is writable, so removing it would empty it and then fail.
        expect(readFileSync(join(former, "note", "SKILL.md"), "utf8")).toContain("note body");
        expect(readFileSync(record, "utf8")).toBe(recorded);
      } finally {
        chmodSync(former, 0o755);
      }

      const retried = await sync(places, after);
      expect(retried.ok, JSON.stringify(retried.errors)).toBe(true);
      expect(existsSync(join(former, "note"))).toBe(false);
      expect(existsSync(record)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says in a dry run that a link in a read-only former folder stays, as the real run does",
    async () => {
      const folder = join(root, "mine");
      write(join(folder, "skills", "note", "SKILL.md"), skillMd("note", "note body"));
      const current = plan([local("mine", folder)]);
      const former = join(root, "former-skills");
      const before: SyncHost = {
        ...host(() => current),
        targets: async () => [{ dir: former, agents: ["fake"] }],
      };
      expect((await sync(places, before)).ok).toBe(true);
      const after: SyncHost = { ...host(() => current), formerTargets: () => [former] };
      const removed = (report: Awaited<ReturnType<typeof sync>>) =>
        report.targets.find(({ dir }) => dir === former)?.removed;

      chmodSync(former, 0o555);
      try {
        for (const dryRun of [true, false]) {
          const blocked = await sync(places, after, { dryRun });
          expect(blocked.ok).toBe(false);
          expect(JSON.stringify(blocked.errors)).toContain(join("former-skills", "note"));
          expect(removed(blocked)).toEqual([]);
        }
      } finally {
        chmodSync(former, 0o755);
      }
      expect(removed(await sync(places, after, { dryRun: true }))).toEqual(["note"]);
      expect(removed(await sync(places, after))).toEqual(["note"]);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says in a dry run that a copy with a read-only folder inside stays, as the real run does",
    async () => {
      const folder = join(root, "mine");
      write(join(folder, "skills", "note", "SKILL.md"), skillMd("note", "note body"));
      write(join(folder, "skills", "note", "assets", "guide.txt"), "guide");
      const current = plan([local("mine", folder)]);
      const former = join(root, "former-skills");
      const before: SyncHost = {
        ...host(() => current),
        targets: async () => [{ dir: former, agents: ["fake"] }],
      };
      expect((await sync(places, before, { copy: true })).ok).toBe(true);
      const after: SyncHost = { ...host(() => current), formerTargets: () => [former] };
      const removed = (report: Awaited<ReturnType<typeof sync>>) =>
        report.targets.find(({ dir }) => dir === former)?.removed;

      // Wherever the copy is: under its name, or where a run that deleted part of it left the rest.
      const assets = () => {
        const work = readdirSync(former).find((name) => name.startsWith(".pruning-"));
        return join(former, ...(work ? [work, "copy"] : ["note"]), "assets");
      };
      chmodSync(assets(), 0o555);
      try {
        for (const dryRun of [true, false, true]) {
          const blocked = await sync(places, after, { dryRun });
          expect(blocked.ok).toBe(false);
          expect(removed(blocked)).toEqual([]);
          expect(readFileSync(join(assets(), "guide.txt"), "utf8")).toBe("guide");
        }
      } finally {
        chmodSync(assets(), 0o755);
      }
      const finished = await sync(places, after);
      expect(finished.ok, JSON.stringify(finished.errors)).toBe(true);
      expect(removed(finished)).toEqual(["note"]);
      expect(readdirSync(former)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports no error for a read-only former folder whose only skill stays",
    async () => {
      const folder = join(root, "mine");
      write(join(folder, "skills", "note", "SKILL.md"), skillMd("note", "note body"));
      const current = plan([local("mine", folder)]);
      const former = join(root, "former-skills");
      const before: SyncHost = {
        ...host(() => current),
        targets: async () => [{ dir: former, agents: ["fake"] }],
      };
      expect((await sync(places, before, { copy: true })).ok).toBe(true);
      // A folder of the user's own blocks the replacement, so the former copy is kept.
      mkdirSync(join(target, "note"), { recursive: true });
      const after: SyncHost = {
        ...host(() => current),
        formerTargets: () => [former],
        replacementTargets: () => new Map([[former, new Set([target])]]),
      };

      chmodSync(former, 0o555);
      try {
        for (const dryRun of [true, false]) {
          const report = await sync(places, after, { dryRun });
          expect(JSON.stringify(report.errors)).not.toContain("former-skills");
          expect(existsSync(join(former, "note", "SKILL.md"))).toBe(true);
        }
      } finally {
        chmodSync(former, 0o755);
      }
    },
  );

  it.each([false, true])("handles former copy deletion failure (partial: %s)", async (partial) => {
    const folder = join(root, "mine");
    write(join(folder, "skills", "note", "SKILL.md"), skillMd("note", "note body"));
    write(join(folder, "skills", "note", "keep.txt"), "remainder");
    const current = plan([local("mine", folder)]);
    const former = join(root, "former-skills");
    const record = join(former, ".toolkit-manifest.json");
    const before: SyncHost = {
      ...host(() => current),
      targets: async () => [{ dir: former, agents: ["fake"] }],
    };
    expect((await sync(places, before, { copy: true })).ok).toBe(true);
    const recorded = readFileSync(record, "utf8");
    const after: SyncHost = { ...host(() => current), formerTargets: () => [former] };

    // The copy moves aside, then its removal fails once.
    const remove = fs.rmSync;
    let failed = false;
    vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
      if (!failed && typeof path === "string" && path.endsWith(join("", "copy"))) {
        failed = true;
        if (partial) remove(join(path, "SKILL.md"));
        throw Object.assign(new Error("EACCES: permission denied, rm"), { code: "EACCES" });
      }
      remove(path, options);
    });
    syncBuiltinESMExports();
    try {
      const denied = await sync(places, after);
      expect(failed).toBe(true);
      expect(denied.ok).toBe(false);
      if (partial) {
        const work = readdirSync(former).find((name) => name.startsWith(".pruning-"))!;
        expect(existsSync(join(former, "note"))).toBe(false);
        expect(readFileSync(join(former, work, "copy", "keep.txt"), "utf8")).toBe("remainder");
        expect(JSON.stringify(denied.errors)).toContain(work);
      } else {
        expect(readdirSync(former).sort()).toEqual([".toolkit-manifest.json", "note"]);
        expect(readFileSync(join(former, "note", "SKILL.md"), "utf8")).toContain("note body");
        expect(readFileSync(record, "utf8")).toBe(recorded);
      }
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }

    // The next run finishes what is left of it.
    const retried = await sync(places, after);
    expect(retried.ok, JSON.stringify(retried.errors)).toBe(true);
    expect(retried.targets.find(({ dir }) => dir === former)?.removed).toEqual(["note"]);
    expect(readdirSync(former)).toEqual([]);
  });

  /** A former copy, optionally left by a run stopped before or after moving it aside. */
  async function stoppedMidRemoval(moved: boolean | "fresh" = true) {
    const folder = join(root, "mine");
    write(join(folder, "skills", "note", "SKILL.md"), skillMd("note", "note body"));
    const current = plan([local("mine", folder)]);
    const former = join(root, "former-skills");
    const record = join(former, ".toolkit-manifest.json");
    const before: SyncHost = {
      ...host(() => current),
      targets: async () => [{ dir: former, agents: ["fake"] }],
    };
    expect((await sync(places, before, { copy: true })).ok).toBe(true);
    const staged = join(former, ".pruning-Ab12Cd");
    if (moved !== "fresh") {
      mkdirSync(staged);
      if (moved) renameSync(join(former, "note"), join(staged, "copy"));
      const manifest = JSON.parse(readFileSync(record, "utf8"));
      manifest.links.note.pruneAside = ".pruning-Ab12Cd";
      writeFileSync(record, JSON.stringify(manifest));
    }
    const after: SyncHost = { ...host(() => current), formerTargets: () => [former] };
    const removed = (report: Awaited<ReturnType<typeof sync>>) =>
      report.targets.find(({ dir }) => dir === former)?.removed;
    return { former, record, staged, after, removed, current };
  }

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([false, true])(
    "predicts removal of a former copy with an empty read-only child (staged: %s)",
    async (staged) => {
      const {
        former,
        record,
        staged: work,
        after,
        removed,
      } = await stoppedMidRemoval(staged || "fresh");
      const copy = staged ? join(work, "copy") : join(former, "note");
      const empty = join(copy, "empty");
      mkdirSync(empty, 0o555);
      const recorded = readFileSync(record, "utf8");

      const preview = await sync(places, after, { dryRun: true });
      expect(existsSync(empty)).toBe(true);
      expect(readFileSync(record, "utf8")).toBe(recorded);
      const actual = await sync(places, after);
      expect(actual.ok, JSON.stringify(actual.errors)).toBe(true);
      expect(removed(actual)).toEqual(["note"]);
      expect(preview.ok, JSON.stringify(preview.errors)).toBe(true);
      expect(removed(preview)).toEqual(removed(actual));
      expect(readdirSync(former)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "predicts that finishing a stopped removal can't rewrite a read-only record",
    async () => {
      const { former, record, staged, after } = await stoppedMidRemoval();
      const copy = join(staged, "copy", "SKILL.md");
      const recorded = readFileSync(record, "utf8");
      chmodSync(former, 0o555);
      try {
        const preview = await sync(places, after, { dryRun: true });
        expect(readFileSync(copy, "utf8")).toContain("note body");
        expect(readFileSync(record, "utf8")).toBe(recorded);

        const actual = await sync(places, after);
        expect(actual.ok).toBe(false);
        expect(JSON.stringify(actual.errors)).toContain(".toolkit-manifest.json");
        expect(existsSync(copy)).toBe(false);
        expect(readFileSync(record, "utf8")).toBe(recorded);

        expect(preview.ok).toBe(actual.ok);
        expect(JSON.stringify(preview.errors)).toContain(".toolkit-manifest.json");
        const retry = await sync(places, after, { dryRun: true });
        expect(JSON.stringify(retry.errors)).toContain(".toolkit-manifest.json");
      } finally {
        chmodSync(former, 0o755);
      }
      const recovered = await sync(places, after);
      expect(recovered.ok, JSON.stringify(recovered.errors)).toBe(true);
      expect(existsSync(record)).toBe(false);
    },
  );

  it("puts a moved-aside former copy back while the agent still needs it there", async () => {
    const { former, record, current, removed } = await stoppedMidRemoval();
    // A folder of the user's own blocks the replacement, so the former copy is the one in use.
    mkdirSync(join(target, "note"), { recursive: true });
    const needed: SyncHost = {
      ...host(() => current),
      formerTargets: () => [former],
      replacementTargets: () => new Map([[former, new Set([target])]]),
    };

    const preview = await sync(places, needed, { dryRun: true });
    expect(existsSync(join(former, "note"))).toBe(false);
    expect(removed(preview)).toEqual([]);

    const restored = await sync(places, needed);
    expect(JSON.stringify(restored.errors)).not.toContain("former-skills");
    expect(removed(restored)).toEqual([]);
    expect(readdirSync(former).sort()).toEqual([".toolkit-manifest.json", "note"]);
    expect(readFileSync(join(former, "note", "SKILL.md"), "utf8")).toContain("note body");
    expect(JSON.parse(readFileSync(record, "utf8")).links.note.pruneAside).toBeUndefined();
  });

  it("reports a moved-aside copy that lost a file while the agent still needs it", async () => {
    const { former, record, staged, current } = await stoppedMidRemoval();
    rmSync(join(staged, "copy", "SKILL.md"));
    mkdirSync(join(target, "note"), { recursive: true });
    const needed: SyncHost = {
      ...host(() => current),
      formerTargets: () => [former],
      replacementTargets: () => new Map([[former, new Set([target])]]),
    };

    const report = await sync(places, needed);
    expect(JSON.stringify(report.errors)).toContain("incomplete cleanup");
    expect(existsSync(join(staged, "copy"))).toBe(true);
    expect(JSON.parse(readFileSync(record, "utf8")).links.note.pruneAside).toBe(".pruning-Ab12Cd");
  });

  it("leaves what took the name since, when it finishes a removal a stopped run began", async () => {
    const { former, staged, after, removed } = await stoppedMidRemoval();
    // The same skill again, put there by hand: the record is for the copy that was moved.
    fs.cpSync(join(staged, "copy"), join(former, "note"), { recursive: true });

    const finished = await sync(places, after);
    expect(finished.ok, JSON.stringify(finished.errors)).toBe(true);
    expect(removed(finished)).toEqual(["note"]);
    expect(readdirSync(former)).toEqual(["note"]);
    expect(readFileSync(join(former, "note", "SKILL.md"), "utf8")).toContain("note body");
  });

  it("finishes removing a former copy that a stopped run left moved aside", async () => {
    const { former, staged, after, removed } = await stoppedMidRemoval();

    const preview = await sync(places, after, { dryRun: true });
    expect(removed(preview)).toEqual(["note"]);
    expect(existsSync(join(staged, "copy", "SKILL.md"))).toBe(true);

    const finished = await sync(places, after);
    expect(finished.ok, JSON.stringify(finished.errors)).toBe(true);
    expect(removed(finished)).toEqual(["note"]);
    expect(readdirSync(former)).toEqual([]);
  });

  it("puts a moved-aside former copy back under its name when it holds something new", async () => {
    const { former, staged, after, removed } = await stoppedMidRemoval();
    write(join(staged, "copy", "mine.txt"), "mine");

    const preview = await sync(places, after, { dryRun: true });
    expect(removed(preview)).toEqual([]);
    expect(existsSync(join(staged, "copy", "mine.txt"))).toBe(true);

    const restored = await sync(places, after);
    expect(restored.ok, JSON.stringify(restored.errors)).toBe(true);
    expect(removed(restored)).toEqual([]);
    expect(JSON.stringify(restored.targets)).toContain("changed since");
    expect(readdirSync(former)).toEqual(["note"]);
    expect(readFileSync(join(former, "note", "mine.txt"), "utf8")).toBe("mine");
    expect(readFileSync(join(former, "note", "SKILL.md"), "utf8")).toContain("note body");
  });

  it("keeps a changed moved-aside copy where it is while its name is taken", async () => {
    const { former, record, staged, after } = await stoppedMidRemoval();
    write(join(staged, "copy", "mine.txt"), "mine");
    write(join(former, "note", "other.txt"), "other");

    const blocked = await sync(places, after);
    expect(JSON.stringify(blocked.errors)).toContain("incomplete cleanup");
    expect(readFileSync(join(staged, "copy", "mine.txt"), "utf8")).toBe("mine");
    expect(readFileSync(join(former, "note", "other.txt"), "utf8")).toBe("other");
    expect(JSON.parse(readFileSync(record, "utf8")).links.note.pruneAside).toBe(".pruning-Ab12Cd");
  });

  it("removes a former copy that a run stopped before moving it aside", async () => {
    const { former, after, removed } = await stoppedMidRemoval(false);

    const finished = await sync(places, after);
    expect(finished.ok, JSON.stringify(finished.errors)).toBe(true);
    expect(removed(finished)).toEqual(["note"]);
    expect(readdirSync(former)).toEqual([]);
  });

  it("writes where a former copy goes into the record before it moves the copy", async () => {
    const { former, record, after } = await stoppedMidRemoval(false);
    rmSync(join(former, ".pruning-Ab12Cd"), { recursive: true });
    const clean = JSON.parse(readFileSync(record, "utf8"));
    delete clean.links.note.pruneAside;
    writeFileSync(record, JSON.stringify(clean));

    const rename = fs.renameSync;
    let seen: string | undefined;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (typeof to === "string" && to.endsWith(join("", "copy")))
        seen = JSON.parse(readFileSync(record, "utf8")).links.note.pruneAside;
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      expect((await sync(places, after)).ok).toBe(true);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(seen).toMatch(/^\.pruning-[a-zA-Z0-9]+$/);
    expect(readdirSync(former)).toEqual([]);
  });

  it("removes a former copy whose name is as long as a name can be", async () => {
    const name = "n".repeat(255);
    const folder = join(root, "mine");
    write(join(folder, "skills", name, "SKILL.md"), skillMd(name, "long body"));
    const current = plan([local("mine", folder)]);
    const former = join(root, "former-skills");
    const before: SyncHost = {
      ...host(() => current),
      targets: async () => [{ dir: former, agents: ["fake"] }],
    };
    expect((await sync(places, before, { copy: true })).ok).toBe(true);
    expect(existsSync(join(former, name, "SKILL.md"))).toBe(true);

    const pruned = await sync(places, { ...host(() => current), formerTargets: () => [former] });
    expect(pruned.ok, JSON.stringify(pruned.errors)).toBe(true);
    expect(readdirSync(former)).toEqual([]);
  });

  it("leaves a folder of the user's alone whatever its name while it removes a former copy", async () => {
    const folder = join(root, "mine");
    write(join(folder, "skills", "note", "SKILL.md"), skillMd("note", "note body"));
    const current = plan([local("mine", folder)]);
    const former = join(root, "former-skills");
    const before: SyncHost = {
      ...host(() => current),
      targets: async () => [{ dir: former, agents: ["fake"] }],
    };
    expect((await sync(places, before, { copy: true })).ok).toBe(true);
    write(join(former, `.pruning.${process.pid}`, "mine.txt"), "mine");
    write(join(former, ".pruning-", "mine.txt"), "mine");

    const pruned = await sync(places, { ...host(() => current), formerTargets: () => [former] });
    expect(pruned.ok, JSON.stringify(pruned.errors)).toBe(true);
    expect(readdirSync(former).sort()).toEqual([".pruning-", `.pruning.${process.pid}`].sort());
    expect(readFileSync(join(former, `.pruning.${process.pid}`, "mine.txt"), "utf8")).toBe("mine");
  });

  it("does nothing on a second run of the same plan", async () => {
    const folder = join(root, "mine");
    write(join(folder, "skills", "note", "SKILL.md"), skillMd("note", "note body"));
    const current = plan([local("mine", folder)]);
    expect(
      (
        await sync(
          places,
          host(() => current),
        )
      ).skills.added,
    ).toEqual(["note"]);
    const before = contents(target);
    const record = readFileSync(join(target, ".toolkit-manifest.json"), "utf8");

    const again = await sync(
      places,
      host(() => current),
    );

    expect(again.ok, JSON.stringify(again.errors)).toBe(true);
    expect(again.skills).toMatchObject({ names: ["note"], added: [], removed: [], updated: [] });
    expect(again.files).toMatchObject({ added: [], removed: [], updated: [] });
    expect(again.hooks).toEqual([]);
    expect(contents(target)).toEqual(before);
    expect(readFileSync(join(target, ".toolkit-manifest.json"), "utf8")).toBe(record);
  });

  it.skipIf(process.platform === "win32")(
    "installs a vendored skill whose SKILL.md links to a file elsewhere in the source",
    async () => {
      const vendor = upstream("vendor", {
        "docs/body.md": skillMd("demo", "shared body"),
        "skills/demo/notes.md": "notes\n",
      });
      const demo = join(root, "upstream", "vendor", "skills", "demo");
      symlinkSync(join("..", "..", "docs", "body.md"), join(demo, "SKILL.md"));
      vendor.commit({});

      const result = await sync(
        places,
        host(() => plan([vendored("vendor", vendor.url)])),
      );

      expect(result.ok, JSON.stringify(result.errors)).toBe(true);
      expect(result.skills.added).toEqual(["demo"]);
      const stored = join(places.state, "store", "vendor", "live", "demo");
      expect(lstatSync(join(stored, "SKILL.md")).isFile()).toBe(true);
      expect(readFileSync(join(stored, "SKILL.md"), "utf8")).toBe(skillMd("demo", "shared body"));
      expect(readFileSync(join(stored, "notes.md"), "utf8")).toBe("notes\n");
    },
  );

  it.skipIf(process.platform === "win32")(
    "installs a skill under a skills glob whose SKILL.md links to a file outside the glob's folder",
    async () => {
      const vendor = upstream("vendor", {
        "docs/body.md": skillMd("demo", "shared body"),
        "skills/demo/notes.md": "notes\n",
        "skills/other/SKILL.md": skillMd("other", "other body"),
      });
      const demo = join(root, "upstream", "vendor", "skills", "demo");
      symlinkSync(join("..", "..", "docs", "body.md"), join(demo, "SKILL.md"));
      vendor.commit({});
      const globbed = { ...vendored("vendor", vendor.url), skills: "skills/*" };

      const first = await sync(
        places,
        host(() => plan([globbed])),
      );

      expect(first.ok, JSON.stringify(first.errors)).toBe(true);
      expect(first.skills.added.toSorted()).toEqual(["demo", "other"]);
      const stored = join(places.state, "store", "vendor", "live", "demo");
      expect(lstatSync(join(stored, "SKILL.md")).isFile()).toBe(true);
      expect(readFileSync(join(stored, "SKILL.md"), "utf8")).toBe(skillMd("demo", "shared body"));
      expect(readFileSync(join(stored, "notes.md"), "utf8")).toBe("notes\n");

      const again = await sync(
        places,
        host(() => plan([globbed])),
      );

      expect(again.skills).toMatchObject({ names: ["demo", "other"], added: [], removed: [] });
    },
  );

  const warnings = (result: { sources: { warnings: string[] }[] }) =>
    result.sources.flatMap((source) => source.warnings).join("\n");

  /** A vendored source whose skills/demo has a SKILL.md that links to docs/body.md, and whose other files are `files`. */
  const linkedDemo = (id: string, body: string, files: Record<string, string> = {}) => {
    const vendor = upstream(id, {
      "docs/body.md": body,
      "skills/demo/notes.md": "notes\n",
      ...files,
    });
    symlinkSync(
      join("..", "..", "docs", "body.md"),
      join(root, "upstream", id, "skills", "demo", "SKILL.md"),
    );
    vendor.commit({});
    return vendor;
  };

  it.skipIf(process.platform === "win32")(
    "reads a linked SKILL.md's name as YAML, so a second sync removes nothing",
    async () => {
      const vendor = linkedDemo("vendor", skillMd("demo # comment", "shared body"));
      const globbed = { ...vendored("vendor", vendor.url), skills: "skills/*" };
      const run = () =>
        sync(
          places,
          host(() => plan([globbed])),
        );

      const first = await run();
      const again = await run();

      expect(first.skills.added).toEqual(["demo"]);
      expect(again.skills).toMatchObject({ added: [], removed: [] });
    },
  );

  it.skipIf(process.platform === "win32")(
    "installs a skill beside a linked SKILL.md that has no description",
    async () => {
      const vendor = linkedDemo("vendor", "---\nname: demo\n---\nbody\n", {
        "skills/other/SKILL.md": skillMd("other", "other body"),
      });

      const result = await sync(
        places,
        host(() => plan([vendored("vendor", vendor.url)])),
      );

      expect(result.ok, JSON.stringify(result.errors)).toBe(true);
      expect(result.skills.added).toEqual(["other"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "finds the same skills under skills/** whether a SKILL.md in a folder `skills` does not search is a link or a file",
    async () => {
      const names = async (id: string, link: boolean) => {
        const vendor = upstream(id, {
          "docs/body.md": skillMd("hidden", "body"),
          "skills/visible/SKILL.md": skillMd("visible", "body"),
          ...(link ? {} : { "skills/dist/hidden/SKILL.md": skillMd("hidden", "body") }),
        });
        if (link) {
          const folder = join(root, "upstream", id, "skills", "dist", "hidden");
          mkdirSync(folder, { recursive: true });
          symlinkSync(join("..", "..", "..", "docs", "body.md"), join(folder, "SKILL.md"));
          vendor.commit({});
        }
        const result = await sync(
          places,
          host(() => plan([{ ...vendored(id, vendor.url), skills: "skills/**" }])),
        );
        expect(result.ok, JSON.stringify(result.errors)).toBe(true);
        return result.skills.names.toSorted();
      };

      const linked = await names("linked", true);

      expect(linked).toEqual(["visible"]);
      expect(await names("plain", false)).toEqual(linked);
    },
  );

  it.skipIf(process.platform === "win32")(
    "warns about a SKILL.md that links outside the source, rather than failing for want of skills",
    async () => {
      write(join(root, "shared", "body.md"), skillMd("demo", "shared body"));
      const vendor = upstream("vendor", { "skills/demo/notes.md": "notes\n" });
      symlinkSync(
        join(root, "shared", "body.md"),
        join(root, "upstream", "vendor", "skills", "demo", "SKILL.md"),
      );
      vendor.commit({});

      const result = await sync(
        places,
        host(() => plan([vendored("vendor", vendor.url)])),
      );

      expect(warnings(result)).toContain("skills/demo/SKILL.md links out of the source");
      expect(JSON.stringify(result)).not.toContain("No valid skills found");
      expect(result.skills.added).toEqual([]);
    },
  );

  describe.skipIf(process.platform === "win32")("a folder in place, with a SKILL.md link", () => {
    /** Skills `.agents/skills/tool` and `skills/demo`, the second with a SKILL.md that links outside `folder`. */
    const linkedFolder = (folder: string) => {
      write(join(root, "shared", "body.md"), skillMd("demo", "shared body"));
      write(join(folder, ".agents", "skills", "tool", "SKILL.md"), skillMd("tool", "body"));
      write(join(folder, "skills", "demo", "notes.md"), "notes\n");
      symlinkSync(join(root, "shared", "body.md"), join(folder, "skills", "demo", "SKILL.md"));
    };
    const cloneOf = (followLinks: boolean): Source => {
      const vendor = upstream("vendor", {
        ".agents/skills/tool/SKILL.md": skillMd("tool", "body"),
      });
      const path = join(root, "working");
      git(root, "clone", "--quiet", vendor.url, path);
      write(join(root, "shared", "body.md"), skillMd("demo", "shared body"));
      write(join(path, "skills", "demo", "notes.md"), "notes\n");
      symlinkSync(join(root, "shared", "body.md"), join(path, "skills", "demo", "SKILL.md"));
      return {
        kind: "clone",
        id: "vendor",
        git: vendor.url,
        path,
        update: "auto",
        origin: planFile,
        adopt: false,
        followLinks,
      };
    };

    it("lists a local folder's regular skill and its linked one, and leaves the link alone", async () => {
      const folder = join(root, "mine");
      linkedFolder(folder);

      const result = await sync(
        places,
        host(() => plan([{ ...local("mine", folder), skills: undefined }])),
      );

      expect(result.ok, JSON.stringify(result.errors)).toBe(true);
      expect(result.skills.added.toSorted()).toEqual(["demo", "tool"]);
      expect(lstatSync(join(folder, "skills", "demo", "SKILL.md")).isSymbolicLink()).toBe(true);
      expect(readdirSync(join(folder, "skills", "demo")).toSorted()).toEqual([
        "SKILL.md",
        "notes.md",
      ]);
    });

    it("lists both skills of a clone that follows links", async () => {
      const source = cloneOf(true);

      const result = await sync(
        places,
        host(() => plan([source])),
      );

      expect(result.ok, JSON.stringify(result.errors)).toBe(true);
      expect(result.skills.added.toSorted()).toEqual(["demo", "tool"]);
    });

    it("warns about a link that leaves a clone that does not follow links", async () => {
      const source = cloneOf(false);

      const result = await sync(
        places,
        host(() => plan([source])),
      );

      expect(result.skills.added).toEqual(["tool"]);
      expect(warnings(result)).toContain("skills/demo/SKILL.md links outside");
      expect(warnings(result)).toContain('"followLinks": true');
    });
  });

  it("forks a vendored skill into the personal folder, then merges an upstream change into it", async () => {
    const vendor = upstream("vendor", {
      "skills/tool/SKILL.md": skillMd("tool", "one", "two", "three", "four", "five"),
    });
    const personal = join(root, "personal");
    write(join(personal, "skills", "mine", "SKILL.md"), skillMd("mine", "mine body"));
    let current = plan([local("personal", personal, true), vendored("vendor", vendor.url)]);
    const engine = host(() => current);
    const first = await sync(places, engine);
    expect(first.ok, JSON.stringify(first.errors)).toBe(true);
    expect(first.skills.added.toSorted()).toEqual(["mine", "tool"]);
    const base = vendor.head();

    const { changes, calls, editForks } = recorder();
    const forked = await forkSkill(places, current, "tool", { editForks });

    const forkedDir = join(personal, "skills", "tool");
    expect(forked.to).toBe(forkedDir);
    expect(forked.manifest).toEqual({ file: planFile, push: false });
    expect(changes).toEqual([
      {
        name: "tool",
        fork: { from: vendor.url, path: "skills/tool", base, upstream: "git" },
        exclude: "vendor",
      },
    ]);
    expect(calls).toEqual(["check", "save"]);
    expect(readFileSync(join(forkedDir, "SKILL.md"), "utf8")).toBe(
      skillMd("tool", "one", "two", "three", "four", "five"),
    );
    expect(existsSync(join(places.state, "store", "vendor", "live", "tool"))).toBe(false);

    // What a program's editForks would have written: the fork, and the vendor source leaving it out.
    const change = changes[0] as Extract<ForkChange, { name: string }>;
    current = plan([local("personal", personal, true), vendored("vendor", vendor.url, ["tool"])], {
      forks: { tool: change.fork },
    });
    write(
      join(forkedDir, "SKILL.md"),
      skillMd("tool", "one", "TWO (mine)", "three", "four", "five"),
    );
    vendor.commit({
      "skills/tool/SKILL.md": skillMd("tool", "one", "two", "three", "four", "FIVE (theirs)"),
    });
    const second = await sync(places, engine);
    expect(second.ok, JSON.stringify(second.errors)).toBe(true);
    expect(realpathSync(join(target, "tool"))).toBe(forkedDir);

    const skillFile = join(forkedDir, "SKILL.md");
    const before = readFileSync(skillFile, "utf8");
    const save = vi.fn();
    await expect(
      mergeSkill(places, current, "tool", {
        editForks: () => ({
          file: planFile,
          push: false,
          save,
          check() {
            throw new Error("rejected edit");
          },
        }),
      }),
    ).rejects.toThrow("rejected edit");
    expect(readFileSync(skillFile, "utf8")).toBe(before);
    expect(save).not.toHaveBeenCalled();

    const merged = await mergeSkill(places, current, "tool", { editForks });

    expect(merged.conflicts).toEqual([]);
    expect(merged.into).toBe(forkedDir);
    expect(readFileSync(join(forkedDir, "SKILL.md"), "utf8")).toBe(
      skillMd("tool", "one", "TWO (mine)", "three", "four", "FIVE (theirs)"),
    );
    expect(changes[1]).toEqual({ key: "tool", base: vendor.head() });
    expect(calls).toEqual(["check", "save", "check", "save"]);
  });
});

it("keeps the schema version when the program is called version", async () => {
  const report = await sync(
    { ...places, program: "version" },
    host(() => plan([])),
  );
  expect(report.version).toBe(1);
  expect(report.program).toEqual({ name: "version", version: "9.9.9" });
  expect(JSON.parse(readFileSync(join(places.state, "last-run.json"), "utf8")).version).toBe(1);
});

it("only reuses the lock of an enclosing command for the same state directory", async () => {
  const other = { ...places, state: join(root, "other") };
  const engine = host(() => plan([]));
  const entered = Promise.withResolvers<void>();
  const leave = Promise.withResolvers<void>();
  const command = withSyncLock(places, "fork", async () => {
    await sync(places, engine);
    entered.resolve();
    await leave.promise;
  });
  try {
    await Promise.race([entered.promise, command]);
    await expect(sync(places, engine)).rejects.toThrow(/lock|running/i);
    await sync(other, {
      ...engine,
      async load(ctx) {
        expect(existsSync(join(other.state, "sync.lock"))).toBe(true);
        return engine.load(ctx);
      },
    });
  } finally {
    leave.resolve();
    await command;
  }
});

it("keeps the live sync lock when a worker with the same PID contends", async () => {
  const engine = host(() => plan([]));
  const entered = Promise.withResolvers<void>();
  const leave = Promise.withResolvers<void>();
  const running = sync(places, {
    ...engine,
    async load(ctx) {
      entered.resolve();
      await leave.promise;
      return engine.load(ctx);
    },
  });
  await Promise.race([entered.promise, running]);
  const worker = new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.entry).then(({ sync }) => sync(workerData.places, {
      load: async () => workerData.plan,
      targets: async () => [], formerTargets: () => [], kinds: {},
      command: 'toolkit', version: '1.0.0',
    })).then(() => parentPort.postMessage('acquired'), (error) => parentPort.postMessage(error.message));
  `,
    {
      eval: true,
      workerData: {
        entry: new URL("../dist/sync.mjs", import.meta.url).href,
        places,
        plan: { plan: plan([]), name: planFile },
      },
    },
  );
  try {
    const outcome = await new Promise<string>((done, fail) =>
      worker.once("message", done).once("error", fail),
    );
    expect(outcome).toMatch(/another toolkit sync is running/);
    expect(existsSync(join(places.state, "sync.lock"))).toBe(true);
  } finally {
    leave.resolve();
    await running;
    await worker.terminate();
  }
});

it("aborts a slow host and keeps its lock until the host settles", async () => {
  vi.stubEnv("TOOLKIT_SYNC_TIMEOUT_MS", "50");
  const engine = host(() => plan([]));
  const lock = join(places.state, "sync.lock");
  const aborted = Promise.withResolvers<void>();
  const leave = Promise.withResolvers<void>();
  const result = sync(places, {
    ...engine,
    async load(ctx) {
      ctx.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      await leave.promise;
      return engine.load(ctx);
    },
  });
  try {
    await aborted.promise;
    expect(existsSync(lock)).toBe(true);
    await expect(sync(places, engine)).rejects.toThrow(/lock|running/i);
  } finally {
    leave.resolve();
    await expect(result).rejects.toThrow("while loading the manifest");
  }
  expect(existsSync(lock)).toBe(false);
  expect(existsSync(join(places.state, "last-run.json"))).toBe(false);
});

it("leaves global fetch alone during overlapping index syncs", async () => {
  const entered = Promise.withResolvers<void>();
  const leave = Promise.withResolvers<void>();
  const fetcher: typeof fetch = async (input) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.startsWith("https://second.example/")) {
      entered.resolve();
      await leave.promise;
    }
    return new Response(null, { status: 404 });
  };
  vi.stubGlobal("fetch", fetcher);
  const run = (id: string) =>
    sync(
      { ...places, state: join(root, id) },
      host(() =>
        plan([
          {
            kind: "index",
            id,
            index: `https://${id}.example/`,
            update: "auto",
            origin: planFile,
          },
        ]),
      ),
    );
  const second = run("second");
  try {
    await Promise.race([entered.promise, second]);
    expect(globalThis.fetch).toBe(fetcher);
    expect((await run("first")).ok).toBe(false);
    expect(globalThis.fetch).toBe(fetcher);
  } finally {
    leave.resolve();
    await second;
    vi.unstubAllGlobals();
  }
});

it("keeps the previous index skill and state when staging times out", async () => {
  const routes: Routes = new Map();
  vi.stubGlobal("fetch", ((input) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const route = routes.get(url.pathname);
    return Promise.resolve(
      route
        ? new Response(typeof route.body === "string" ? route.body : Uint8Array.from(route.body), {
            headers: { "content-type": route.type },
          })
        : new Response(null, { status: 404 }),
    );
  }) satisfies typeof fetch);
  const publish = (version: string) =>
    serveIndexV2(routes, [{ name: "tool", files: { "SKILL.md": skillMd("tool", version) } }]);
  const current = plan(
    [
      {
        kind: "index",
        id: "site",
        index: "https://site.example/",
        update: "auto",
        origin: planFile,
      },
    ],
    { hooks: [{ name: "changed", run: "echo changed", on: ["site:**"] }] },
  );
  const engine = host(() => current);
  const linked = join(target, "tool", "SKILL.md");
  const state = join(places.state, "state.json");
  try {
    publish("first");
    expect((await sync(places, engine)).ok).toBe(true);
    const oldState = readFileSync(state, "utf8");
    expect(readFileSync(linked, "utf8")).toBe(skillMd("tool", "first"));
    publish("second");
    vi.stubEnv("TOOLKIT_SYNC_TIMEOUT_MS", "1000");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const writeFile = fsPromises.writeFile;
    let expired = false;
    vi.spyOn(fsPromises, "writeFile").mockImplementation(async (path, data, options) => {
      await writeFile(path, data, options);
      if (!expired && String(path).includes(`.stage-${process.pid}`)) {
        expired = true;
        await vi.advanceTimersByTimeAsync(1000);
      }
    });
    syncBuiltinESMExports();
    await expect(sync(places, engine)).rejects.toThrow("while fetching site");
    expect(expired).toBe(true);
    expect(readFileSync(linked, "utf8")).toBe(skillMd("tool", "first"));
    expect(readFileSync(state, "utf8")).toBe(oldState);
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("keeps surviving Codex hook groups unchanged when their source is unavailable", async () => {
  const folder = join(root, "definitions");
  const codexHome = join(home, ".codex");
  const file = join(codexHome, "hooks.json");
  const group = (command: string) => ({ hooks: [{ type: "command", command }] });
  const first = group("echo first");
  const second = group("echo second");
  const user = group("echo user");
  write(join(folder, "codex.json"), JSON.stringify({ hooks: { SessionStart: [first, second] } }));
  write(file, JSON.stringify({ hooks: { SessionStart: [user] } }));
  const current = plan([
    { ...local("defs", folder), files: { agentHooks: { codex: "codex.json" } } },
  ]);
  current.root.agents = ["codex"];
  const engine: SyncHost = {
    ...host(() => current),
    targets: async () => [{ dir: target, agents: ["codex"] }],
    kinds: { codex: { home: () => codexHome, agentHooks: { style: "file", file: () => file } } },
  };
  const mark = { [`x-hook-owner:${PROGRAM}`]: "defs" };
  expect((await sync(places, engine)).ok).toBe(true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    hooks: { SessionStart: [user, { ...mark, ...first }, { ...mark, ...second }] },
  });

  const edited = JSON.stringify({ hooks: { SessionStart: [user, { ...mark, ...second }] } });
  write(file, edited);
  renameSync(folder, join(root, "unavailable"));
  const report = await sync(places, engine);
  expect(report.errors).toEqual([`defs: ${folder} does not exist`]);
  expect(readFileSync(file, "utf8")).toBe(edited);
});

it("does not write a Claude plugin unless the host enables it", async () => {
  const folder = join(root, "definitions");
  const claudeHome = join(home, ".claude");
  write(
    join(folder, "claude.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hello" }] }],
      },
    }),
  );
  const current = plan([
    { ...local("defs", folder), files: { agentHooks: { "claude-code": "claude.json" } } },
  ]);
  current.root.agents = ["claude-code"];
  const engine = { ...host(() => current), kinds: { "claude-code": { home: () => claudeHome } } };
  const report = await sync(places, engine);
  expect(report.ok).toBe(true);
  expect(report.entries?.added).toEqual([]);
  expect(existsSync(join(claudeHome, "skills", PROGRAM))).toBe(false);
});
