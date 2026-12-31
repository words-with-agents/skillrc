// The sync engine on its own, through its barrel: a hand-built Plan and a SyncHost of a program
// that is not fleetrc. Every folder it touches, HOME and git's config included, is a temp one.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  chmodSync,
  existsSync,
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
import { basename, delimiter, dirname, join, relative } from "node:path";
import { Worker } from "node:worker_threads";
import { hasControllingTerminal } from "fleethosts/exec";
import { create } from "tar";
import {
  cloneKey,
  copiedFiles,
  hashValue,
  linkTargetDir,
  mergeRecoveryPointer,
  readTargetManifest,
  type Places,
} from "skillrc/io";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  diffSkill,
  type ForkChange,
  forkSkill,
  type GitSource,
  type Hook,
  type LocalSource,
  type NpmSource,
  mergeSkill,
  type Plan,
  type PlanEdit,
  type Report,
  type Source,
  loadState,
  skillRevisions,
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

function cloneHost(url: string, dir: string, update: "auto" | "review") {
  return host(() =>
    plan([
      {
        kind: "clone",
        id: "working",
        git: url,
        path: dir,
        adopt: false,
        followLinks: false,
        update,
        origin: planFile,
      },
    ]),
  );
}

describe("the sync engine under another program's name", () => {
  it("reviews both paths of a rename and holds edits to the old path", async () => {
    const old = " old.md";
    const next = "new.md";
    const remote = upstream("clone", {
      [old]: "original",
      "skills/note/SKILL.md": skillMd("note"),
    });
    const dir = join(root, "working");
    const engine = cloneHost(remote.url, dir, "review");
    const installed = await sync(places, engine);
    expect(installed.sources[0]?.changed).toContain(old);
    git(dir, "config", "diff.renames", "true");
    git(join(root, "upstream", "clone"), "mv", old, next);
    remote.commit({});
    const review = await sync(places, engine);
    expect(review.pending[0]?.files).toEqual([old, next]);

    write(join(dir, old), "mine");
    const held = await sync(places, engine, { apply: "working" });
    expect(held.held[0]?.files).toEqual([old]);
    expect(readFileSync(join(dir, old), "utf8")).toBe("mine");
    write(join(dir, old), "original");
    const applied = await sync(places, engine, { apply: "working" });
    expect(applied.sources[0]?.changed).toEqual([old, next]);
  });

  it.each([false, true])(
    "reports the working clone's actual commit (squash: %s)",
    async (squash) => {
      const file = "skills/note/SKILL.md";
      const remote = upstream("clone", { [file]: skillMd("note", "before") });
      const dir = join(root, "working");
      const engine = cloneHost(remote.url, dir, "auto");
      const installed = await sync(places, engine);
      expect(installed.sources[0]).toMatchObject({ status: "installed", to: remote.head() });
      const before = remote.head();
      if (squash) git(dir, "config", "branch.main.mergeOptions", "--squash");
      remote.commit({ [file]: skillMd("note", "after") });

      const report = await sync(places, engine);

      const expected = squash ? before : remote.head();
      expect(git(dir, "rev-parse", "HEAD")).toBe(expected);
      expect(report.sources[0]).toMatchObject({
        from: before,
        to: expected,
        changed: squash ? [] : [file],
      });
      expect(loadState(places).sources.working?.commit).toBe(expected);
    },
  );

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
    expect(readdirSync(target).filter((name) => /fleetrc/i.test(name))).toEqual([]);
    expect(report.hooks).toEqual([
      expect.objectContaining({ name: "notify", code: 0, matched: ["mine:skills/note/SKILL.md"] }),
    ]);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
      hook: "notify",
      changed: "mine:skills/note/SKILL.md",
    });
  });

  it.skipIf(process.platform === "win32")(
    "keeps local skills and commands usable after moving a project",
    async () => {
      let project = dirname(planFile);
      target = join(project, ".fake", "skills");
      const external = join(root, "external");
      write(join(external, "skills", "other", "SKILL.md"), skillMd("other"));
      write(join(project, "skills", "note", "SKILL.md"), skillMd("note"));
      write(join(project, "commands", "hello.md"), "hello");
      const engine: SyncHost = {
        ...host(() =>
          plan([
            { ...local("mine", project), files: { commands: { fake: "commands/*" } } },
            local("outside", external),
          ]),
        ),
        kinds: {
          fake: {
            home: () => join(project, ".fake"),
            commands: () => join(project, ".fake", "commands"),
          },
        },
      };
      expect((await sync(places, engine)).ok).toBe(true);
      const moved = join(root, "deeper", "moved");
      mkdirSync(dirname(moved));
      renameSync(project, moved);
      project = moved;
      planFile = join(project, "plan.json");
      target = join(project, ".fake", "skills");
      const note = join(project, "skills", "note");
      expect(realpathSync(join(target, "note"))).toBe(note);
      expect(realpathSync(join(target, "other"))).toBe(join(external, "skills", "other"));
      expect(readFileSync(join(project, ".fake", "commands", "hello.md"), "utf8")).toBe("hello");
      expect((await sync(places, engine)).ok).toBe(true);
      expect(readTargetManifest(places, target).links.note?.target).toBe(note);
    },
  );

  it("reports command changes only from the source linked to the agent", async () => {
    const sources = ["mine", "other"].map((id) => {
      const folder = join(root, id);
      write(join(folder, "commands", "hello.md"), id);
      return { ...local(id, folder), files: { commands: { fake: "commands/*" } } };
    });
    const engine: SyncHost = {
      ...host(() => plan(sources)),
      kinds: { fake: { home: () => home, commands: () => join(home, "commands") } },
    };
    const first = await sync(places, engine);
    expect(first.files.links).toMatchObject([{ source: "mine" }]);

    write(join(root, "other", "commands", "hello.md"), "shadowed");
    expect((await sync(places, engine)).files.updated).toEqual([]);
    write(join(root, "mine", "commands", "hello.md"), "linked");
    expect((await sync(places, engine)).files.updated).toEqual(["commands/commands/hello.md"]);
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

  async function formerSkills(
    mode: "copy" | "link",
    files: Record<string, string> = { "note/SKILL.md": skillMd("note", "note body") },
    former = join(root, "former-skills"),
  ) {
    const folder = join(root, "mine");
    for (const [file, text] of Object.entries(files)) write(join(folder, "skills", file), text);
    const current = plan([local("mine", folder)]);
    const before: SyncHost = {
      ...host(() => current),
      targets: async () => [{ dir: former, agents: ["fake"] }],
    };
    const installed = await sync(places, before, mode === "copy" ? { copy: true } : undefined);
    expect(installed.ok, JSON.stringify(installed.errors)).toBe(true);

    const after: SyncHost = { ...host(() => current), formerTargets: () => [former] };
    const withReplacement: SyncHost = {
      ...after,
      replacementTargets: () => new Map([[former, new Set([target])]]),
    };
    const record = join(former, ".toolkit-manifest.json");
    const removed = (report: Report) => report.targets.find(({ dir }) => dir === former)?.removed;
    return { former, record, after, withReplacement, removed };
  }

  it("keeps a link the user put in place of a copy in a former folder", async () => {
    const { former, after, removed } = await formerSkills("copy");
    const path = join(former, "note");
    const source = join(root, "mine", "skills", "note");
    rmSync(path, { recursive: true });
    symlinkSync(source, path, "junction");

    for (const dryRun of [true, false]) {
      const report = await sync(places, after, { dryRun });
      expect(removed(report)).toEqual([]);
      expect(realpathSync(path)).toBe(source);
    }
  });

  it("keeps a skill in a former folder while the folder that replaced it has no usable copy", async () => {
    const { former, withReplacement: after } = await formerSkills("link", {
      "blocked/SKILL.md": skillMd("blocked", "blocked body"),
      "moved/SKILL.md": skillMd("moved", "moved body"),
    });
    expect(readdirSync(former).sort()).toEqual([".toolkit-manifest.json", "blocked", "moved"]);

    // A folder of the user's own sits where the skill would go, so the new folder cannot take it.
    mkdirSync(join(target, "blocked"), { recursive: true });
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
      const { former, after: base } = await formerSkills(
        "link",
        { "blocked/SKILL.md": skillMd("blocked", "blocked body") },
        join(root, "old", "skills"),
      );
      // A link in a parent folder gives the former folder a second path.
      symlinkSync(join(root, "old"), join(root, "linked"), "junction");
      const names = [former, join(root, "linked", "skills")];

      mkdirSync(join(target, "blocked"), { recursive: true });
      const after: SyncHost = {
        ...base,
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
      const { former, record, withReplacement: after } = await formerSkills("link");
      const formerNote = join(former, "note");
      const nextNote = join(target, "note");
      mkdirSync(target, { recursive: true });
      if (scenario === "dependent link") {
        const intermediate = join(root, "alias");
        symlinkSync(former, intermediate, "junction");
        symlinkSync(join(intermediate, "note"), nextNote, "junction");
      } else {
        mkdirSync(nextNote);
        renameSync(formerNote, `${formerNote}.2147483647.rename`);
      }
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
      const { former, record, after, removed } = await formerSkills("copy");
      const recorded = readFileSync(record, "utf8");

      chmodSync(former, 0o555);
      try {
        // A dry run says what the real run is about to say.
        const preview = await sync(places, after, { dryRun: true });
        expect(preview.ok).toBe(false);
        expect(JSON.stringify(preview.errors)).toContain(join("former-skills", "note"));
        expect(removed(preview)).toEqual([]);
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
      const { former, after, removed } = await formerSkills("link");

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
      const { former, after, removed } = await formerSkills("copy", {
        "note/SKILL.md": skillMd("note", "note body"),
        "note/assets/guide.txt": "guide",
      });

      // Wherever the copy is: under its name, or where a run that deleted part of it left the rest.
      const assets = () => {
        const work = readdirSync(former).find((name) => name.startsWith(".pruning-"));
        return join(former, ...(work ? [work, "note", "copy"] : ["note"]), "assets");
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
      const { former, withReplacement: after } = await formerSkills("copy");
      // A folder of the user's own blocks the replacement, so the former copy is kept.
      mkdirSync(join(target, "note"), { recursive: true });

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
    const { former, record, after, removed } = await formerSkills("copy", {
      "note/SKILL.md": skillMd("note", "note body"),
      "note/keep.txt": "remainder",
    });
    const recorded = readFileSync(record, "utf8");

    // The copy moves aside, then its removal fails once.
    const remove = fs.rmSync;
    let failed = false;
    vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
      if (!failed && typeof path === "string" && basename(dirname(path)) === "copy") {
        failed = true;
        if (partial) remove(join(dirname(path), "SKILL.md"));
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
        expect(readFileSync(join(former, work, "note", "copy", "keep.txt"), "utf8")).toBe(
          "remainder",
        );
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
    expect(removed(retried)).toEqual(["note"]);
    expect(readdirSync(former)).toEqual([]);
  });

  /** A former copy, optionally left by a run stopped before or after moving it aside. */
  async function stoppedMidRemoval(moved: boolean | "fresh" = true) {
    const skills = await formerSkills("copy");
    const { former, record } = skills;
    const staged = join(former, ".pruning-Ab12Cd", "note");
    if (moved !== "fresh") {
      mkdirSync(staged, { recursive: true });
      if (moved) renameSync(join(former, "note"), join(staged, "copy"));
      const manifest = JSON.parse(readFileSync(record, "utf8"));
      manifest.pruning = { note: { ...manifest.links.note, pruneAside: ".pruning-Ab12Cd/note" } };
      manifest.pruned = [".pruning-Ab12Cd"];
      delete manifest.links.note;
      writeFileSync(record, JSON.stringify(manifest));
    }
    return { ...skills, staged };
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

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "previews a read-only staged copy when the agent returns",
    async () => {
      const { former, staged, record } = await stoppedMidRemoval();
      const copy = join(staged, "copy");
      const recorded = readFileSync(record, "utf8");
      chmodSync(copy, 0o555);
      try {
        const preview = linkTargetDir(places, former, [], { dryRun: true });
        expect(readFileSync(record, "utf8")).toBe(recorded);
        expect(existsSync(join(copy, "SKILL.md"))).toBe(true);
        const actual = linkTargetDir(places, former, []);
        expect(actual.warnings).toEqual([expect.stringContaining("EACCES")]);
        expect(preview.warnings).toEqual([expect.stringContaining("EACCES")]);
      } finally {
        chmodSync(copy, 0o755);
      }
    },
  );

  it("puts a moved-aside former copy back while the agent still needs it there", async () => {
    const { former, record, withReplacement: needed, removed } = await stoppedMidRemoval();
    // A folder of the user's own blocks the replacement, so the former copy is the one in use.
    mkdirSync(join(target, "note"), { recursive: true });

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
    const { record, staged, withReplacement: needed } = await stoppedMidRemoval();
    rmSync(join(staged, "copy", "SKILL.md"));
    mkdirSync(join(target, "note"), { recursive: true });

    const report = await sync(places, needed);
    expect(JSON.stringify(report.errors)).toContain("incomplete cleanup");
    expect(existsSync(join(staged, "copy"))).toBe(true);
    expect(JSON.parse(readFileSync(record, "utf8")).pruning.note.pruneAside).toBe(
      ".pruning-Ab12Cd/note",
    );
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

  it.skipIf(process.platform === "win32")("leaves a replaced cleanup folder alone", async () => {
    const { staged, after, removed } = await stoppedMidRemoval();
    const outside = join(root, "outside");
    renameSync(staged, outside);
    symlinkSync(outside, staged);
    const finished = await sync(places, after);
    expect(removed(finished)).toEqual([]);
    expect(readFileSync(join(outside, "copy", "SKILL.md"), "utf8")).toContain("note body");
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
    expect(JSON.parse(readFileSync(record, "utf8")).pruning.note.pruneAside).toBe(
      ".pruning-Ab12Cd/note",
    );
  });

  it("removes a former copy that a run stopped before moving it aside", async () => {
    const { former, after, removed } = await stoppedMidRemoval(false);

    const finished = await sync(places, after);
    expect(finished.ok, JSON.stringify(finished.errors)).toBe(true);
    expect(removed(finished)).toEqual(["note"]);
    expect(readdirSync(former)).toEqual([]);
  });

  it("writes where a former copy goes into the record before it moves the copy", async () => {
    const { former, record, after } = await stoppedMidRemoval("fresh");

    const rename = fs.renameSync;
    let seen: string | undefined;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (typeof to === "string" && to.endsWith(join("", "copy")))
        seen = JSON.parse(readFileSync(record, "utf8")).pruning.note.pruneAside;
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      expect((await sync(places, after)).ok).toBe(true);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(seen).toMatch(/^\.pruning-[a-zA-Z0-9]+\/note$/);
    expect(readdirSync(former)).toEqual([]);
  });

  /** Prunes `former` in a process that is killed before its `step`th change there, if it has that many. */
  function killedAt(step: number, former: string): boolean {
    const script = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const [step, former, places, plan, home] = JSON.parse(process.argv[1]);
      let left = step;
      for (const name of ["mkdirSync", "mkdtempSync", "renameSync", "rmSync", "rmdirSync", "writeFileSync"]) {
        const real = fs[name];
        fs[name] = (path, ...rest) => {
          if (String(path).startsWith(former) && --left === 0) process.kill(process.pid, "SIGKILL");
          return real(path, ...rest);
        };
      }
      syncBuiltinESMExports();
      const { sync } = await import(${JSON.stringify(import.meta.resolve("skillrc/sync"))});
      const report = await sync(places, {
        load: async () => ({ plan, name: plan.root.file }),
        targets: async () => [],
        formerTargets: () => [former],
        kinds: { fake: { home: () => home } },
        command: "toolkit",
        version: "9.9.9",
      });
      if (!report.ok) throw new Error(JSON.stringify(report.errors));
    `;
    const args = [step, former, places, plan([local("mine", join(root, "mine"))]), home];
    const child = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script, JSON.stringify(args)],
      { encoding: "utf8" },
    );
    if (child.signal !== "SIGKILL") expect(child.status, child.stderr).toBe(0);
    return child.signal === "SIGKILL";
  }

  const killed = {
    "first/SKILL.md": skillMd("first", "first body"),
    "first/ref/guide.txt": "guide",
    "second/SKILL.md": skillMd("second", "second body"),
    "third/SKILL.md": skillMd("third", "third body"),
  };

  it.skipIf(process.platform === "win32").each(["dropped", "back", "needed"])(
    "keeps a skill recreated after a kill at any step, with its agent %s",
    async (agent) => {
      let recreatedAfter = 0;
      const skills = join(root, "mine", "skills");
      for (let step = 1; ; step++) {
        const { former, record, after, withReplacement } = await formerSkills(
          "copy",
          killed,
          join(root, `former-${step}`),
        );
        const back = {
          ...after,
          formerTargets: () => [],
          targets: async () => [{ dir: former, agents: ["fake"] }],
        };
        write(join(former, "third", "SKILL.md"), "my edit");
        if (!killedAt(step, former)) break;
        const recreated = ["first", "second"].filter((name) => !existsSync(join(former, name)));
        // The same files again, put there by hand: nothing but the record tells them apart.
        for (const name of recreated)
          fs.cpSync(join(skills, name), join(former, name), { recursive: true });
        recreatedAfter += recreated.length;
        const survive = (run: string) => {
          for (const [file, text] of Object.entries(killed))
            if (recreated.includes(file.split("/")[0]!))
              expect(readFileSync(join(former, file), "utf8"), `${run}, step ${step}`).toBe(text);
        };
        if (agent === "needed")
          for (const name of ["first", "second", "third"])
            mkdirSync(join(target, name), { recursive: true });
        if (agent === "back") {
          // An owned copy would follow its source.
          write(join(skills, "first", "SKILL.md"), skillMd("first", "changed upstream"));
          write(join(skills, "second", "SKILL.md"), skillMd("second", "changed upstream"));
          rmSync(join(former, "third"), { recursive: true });
        }
        const next = { dropped: after, back, needed: withReplacement }[agent]!;
        for (const run of ["resumed", "again"]) {
          await sync(places, next, { copy: agent === "back" });
          survive(run);
          for (const name of ["first", "second"])
            if (agent !== "dropped") expect(existsSync(join(former, name, "SKILL.md"))).toBe(true);
        }
        if (agent === "needed") rmSync(target, { recursive: true });
        const ended = await sync(places, after);
        // Its links would be usable replacements in the next step.
        rmSync(target, { recursive: true, force: true });
        expect(ended.ok, `step ${step}: ${JSON.stringify(ended.errors)}`).toBe(true);
        survive("dropped again");
        const left = readdirSync(former).filter((name) => !name.endsWith(".tmp"));
        expect(left.sort(), `step ${step}`).toEqual([
          ...recreated,
          ...(agent === "back" ? [] : ["third"]),
        ]);
        expect(existsSync(record)).toBe(false);
      }
      expect(recreatedAfter).toBeGreaterThan(10);
    },
    // A process for each step, on machines that may be busy.
    180_000,
  );

  it.skipIf(process.platform === "win32")(
    "keeps every file of a fallback copy a kill interrupted, or says what is missing",
    async () => {
      for (let step = 1; ; step++) {
        const { former, withReplacement: needed } = await formerSkills(
          "copy",
          killed,
          join(root, `former-${step}`),
        );
        if (!killedAt(step, former)) break;
        const states = ["first", "second", "third"].map((name) => {
          const works = readdirSync(former).filter((entry) => entry.startsWith(".pruning-"));
          const work = works
            .map((entry) => join(former, entry, name))
            .find((dir) => existsSync(dir));
          const files = Object.keys(killed).filter((file) => file.startsWith(`${name}/`));
          const has = (dir: string) =>
            files.every((file) => existsSync(join(dir, file.slice(name.length + 1))));
          if (has(join(former, name)) || (work && has(join(work, "copy")))) return "whole";
          return work && existsSync(join(work, "copy")) ? "partial" : "removed";
        });
        for (const name of ["first", "second", "third"])
          mkdirSync(join(target, name), { recursive: true });
        const report = await sync(places, needed);
        for (const [index, name] of ["first", "second", "third"].entries()) {
          const at = `${name}, step ${step}`;
          expect(existsSync(join(former, name, "SKILL.md")), at).toBe(states[index] === "whole");
          const said = report.errors.some((error) => error.includes(`${name} is still needed`));
          expect(said, at).toBe(states[index] === "partial");
        }
        rmSync(target, { recursive: true });
      }
    },
    180_000,
  );

  it.each([true, false])(
    "leaves a skill recreated after a stopped removal alone once the agent is back (edited: %s)",
    async (edited) => {
      const { former, record, staged } = await stoppedMidRemoval();
      rmSync(join(staged, "copy", "SKILL.md"));
      renameSync(join(staged, "copy"), join(staged, "removed"));
      const source = join(root, "mine", "skills", "note", "SKILL.md");
      const original = readFileSync(source, "utf8");
      const mine = edited ? skillMd("note", "my own") : original;
      write(join(former, "note", "SKILL.md"), mine);
      const back: SyncHost = {
        ...host(() => plan([local("mine", join(root, "mine"))])),
        targets: async () => [{ dir: former, agents: ["fake"] }],
      };

      const first = await sync(places, back, { copy: true });
      expect(first.targets[0]?.foreign).toEqual(["note"]);
      // An edit of a copy moves into its source; this folder is not a copy.
      expect(readFileSync(source, "utf8")).toBe(original);
      expect(existsSync(staged)).toBe(false);
      expect(JSON.parse(readFileSync(record, "utf8")).links).toEqual({});

      writeFileSync(source, skillMd("note", "changed upstream"));
      await sync(places, back, { copy: true });
      expect(readFileSync(join(former, "note", "SKILL.md"), "utf8")).toBe(mine);
    },
  );

  it("does not write the record for each former copy it removes", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `note-${index}`);
    const { former, record, after, removed } = await formerSkills(
      "copy",
      Object.fromEntries(names.map((name) => [`${name}/SKILL.md`, skillMd(name, "body")])),
    );
    const rename = fs.renameSync;
    let writes = 0;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === record) writes++;
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      expect(removed(await sync(places, after))?.toSorted()).toEqual(names.toSorted());
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(writes).toBe(3);
    expect(readdirSync(former)).toEqual([]);
  });

  it("removes a former copy whose name is as long as a name can be", async () => {
    const name = "n".repeat(255);
    const { former, after } = await formerSkills("copy", {
      [`${name}/SKILL.md`]: skillMd(name, "long body"),
    });
    expect(existsSync(join(former, name, "SKILL.md"))).toBe(true);

    const pruned = await sync(places, after);
    expect(pruned.ok, JSON.stringify(pruned.errors)).toBe(true);
    expect(readdirSync(former)).toEqual([]);
  });

  it("leaves a folder of the user's alone whatever its name while it removes a former copy", async () => {
    const { former, after } = await formerSkills("copy");
    write(join(former, `.pruning.${process.pid}`, "mine.txt"), "mine");
    write(join(former, ".pruning-", "mine.txt"), "mine");

    const pruned = await sync(places, after);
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

describe("skill revisions", () => {
  const five = (line2: string, line5: string) =>
    skillMd("tool", "one", line2, "three", "four", line5);

  it("shows two profiles every skill, catches up offline across three revisions and keeps an edit pending", async () => {
    const vendor = upstream("vendor", {
      "skills/tool/SKILL.md": five("two", "five"),
      "skills/other/SKILL.md": skillMd("other", "other body"),
    });
    const current = plan([vendored("vendor", vendor.url)]);
    const a = vendor.head();
    const engine = host(() => current);
    await sync(places, engine);
    expect(skillRevisions(loadState(places))).toMatchObject([
      { name: "other", status: "current", installed: a, upstream: a },
      { name: "tool", status: "current", installed: a, upstream: a },
    ]);

    // A second profile with its own state and folder gets every skill, not a subset.
    const second: Places = Object.freeze({
      program: PROGRAM,
      state: join(root, "state2"),
      config: join(root, "config2"),
    });
    const target2 = join(home, ".fake2", "skills");
    mkdirSync(target2, { recursive: true });
    const engine2: SyncHost = {
      ...engine,
      targets: async () => [{ dir: target2, agents: ["fake"] }],
    };
    await sync(second, engine2);
    expect(readdirSync(target2).filter((name) => !name.startsWith("."))).toEqual(["other", "tool"]);

    // Profile one edits tool, then upstream moves twice (b, c).
    const live = join(places.state, "store", "vendor", "live", "tool", "SKILL.md");
    write(live, five("TWO (mine)", "five"));
    vendor.commit({ "skills/tool/SKILL.md": five("two", "FIVE (b)") });
    vendor.commit({
      "skills/tool/SKILL.md": five("two", "FIVE (c)"),
      "skills/other/SKILL.md": skillMd("other", "other body c"),
    });
    const c = vendor.head();

    // Offline neither moves, and looking changes nothing.
    await sync(places, engine, { offline: true });
    const stateFile = readFileSync(join(places.state, "state.json"), "utf8");
    expect(skillRevisions(loadState(places))).toMatchObject([
      { name: "other", installed: a },
      { name: "tool", installed: a },
    ]);

    // A dry run is a preview: state is as it was, and nothing shows as installed.
    await sync(places, engine, { dryRun: true });
    expect(readFileSync(join(places.state, "state.json"), "utf8")).toBe(stateFile);

    await sync(places, engine);
    const views = skillRevisions(loadState(places));
    expect(views).toMatchObject([
      { name: "other", status: "current", installed: c, upstream: c },
      { name: "tool", status: "retained", installed: a, upstream: c },
    ]);
    expect(views[1]?.pendingSince).toEqual(expect.any(String));
    expect(JSON.stringify(views)).not.toContain(root);
    expect(skillRevisions(loadState(places))).toEqual(views);

    // The clean profile jumps a, b, c in one sync.
    await sync(second, engine2);
    expect(skillRevisions(loadState(second))).toMatchObject([
      { name: "other", status: "current", installed: c },
      { name: "tool", status: "current", installed: c, upstream: c },
    ]);

    // merge brings the non-overlapping upstream change in and keeps the edit.
    const merged = await mergeSkill(places, current, "tool", { editForks: recorder().editForks });
    expect(merged.conflicts).toEqual([]);
    expect(readFileSync(live, "utf8")).toBe(five("TWO (mine)", "FIVE (c)"));
    expect(skillRevisions(loadState(places))[1]).toMatchObject({
      name: "tool",
      status: "current",
      installed: c,
      upstream: c,
    });
  });

  it("tells a real conflict from a held update", async () => {
    const vendor = upstream("vendor", { "skills/tool/SKILL.md": five("two", "five") });
    const current = plan([vendored("vendor", vendor.url)]);
    const engine = host(() => current);
    await sync(places, engine);
    const a = vendor.head();
    write(
      join(places.state, "store", "vendor", "live", "tool", "SKILL.md"),
      five("two", "FIVE (mine)"),
    );
    vendor.commit({ "skills/tool/SKILL.md": five("two", "FIVE (theirs)") });
    await sync(places, engine);
    expect(skillRevisions(loadState(places))[0]).toMatchObject({
      status: "retained",
      installed: a,
    });

    const merged = await mergeSkill(places, current, "tool", { editForks: recorder().editForks });
    expect(merged.conflicts).toEqual(["SKILL.md"]);
    expect(skillRevisions(loadState(places))[0]).toMatchObject({
      status: "conflict",
      installed: vendor.head(),
      conflicts: ["SKILL.md"],
    });

    // A conflict left in a copy the skill no longer links to is another copy's.
    const file = join(places.state, "state.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.conflicts.tool.dir = join(root, "stale", "tool");
    writeFileSync(file, JSON.stringify(saved));
    expect(skillRevisions(loadState(places))[0]).toMatchObject({ status: "current" });
    expect(skillRevisions(loadState(places))[0]).not.toHaveProperty("conflicts");
  });
});

describe("skill revisions from npm", () => {
  afterEach(() => vi.unstubAllGlobals());

  const base = "https://registry.example";
  const npm = (update: "auto" | "review" = "auto"): NpmSource => ({
    kind: "npm",
    id: "pkg",
    npm: "pkgs",
    registry: base,
    sendToken: false,
    skills: "skills/*",
    update,
    origin: planFile,
  });
  const body = (name: string, ...lines: string[]) => skillMd(name, "one", "two", "three", ...lines);

  /** A registry whose latest version is `serve`d from tarballs `publish` made. */
  function registry(packageName = "pkgs") {
    const tarballs = new Map<string, { bytes: Uint8Array; integrity: string }>();
    let latest = "";
    vi.stubGlobal("fetch", async (input: string) => {
      if (input === `${base}/${packageName}`)
        return Response.json({
          "dist-tags": { latest },
          versions: Object.fromEntries(
            [...tarballs].map(([version, { integrity }]) => [
              version,
              { dist: { tarball: `${base}/${packageName}/${version}.tgz`, integrity } },
            ]),
          ),
        });
      const tarball = tarballs.get(input.slice(`${base}/${packageName}/`.length, -4));
      return tarball ? new Response(tarball.bytes) : new Response(null, { status: 404 });
    });
    return {
      publish(version: string, skills: Record<string, string>) {
        const dir = join(root, "npm", packageName, version);
        for (const [name, text] of Object.entries(skills))
          write(join(dir, "package", "skills", name, "SKILL.md"), text);
        write(join(dir, "package", "package.json"), JSON.stringify({ name: packageName, version }));
        const file = join(dir, "p.tgz");
        create({ cwd: dir, file, gzip: true, sync: true }, ["package"]);
        const bytes = new Uint8Array(readFileSync(file));
        const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
        tarballs.set(version, { bytes, integrity });
        latest = version;
      },
    };
  }
  const live = (name: string) => join(places.state, "store", "pkg", "live", name, "SKILL.md");

  it("keeps local edits and pending updates with skills renamed only in case", async () => {
    const npmRegistry = registry();
    npmRegistry.publish("1.0.0", { a: body("a"), b: body("b") });
    const engine = host(() => plan([npm("review")]));
    await sync(places, engine);
    const before = loadState(places).skills;
    write(live("a"), body("a", "mine"));
    npmRegistry.publish("2.0.0", { a: body("a", "updated"), b: body("b", "updated") });
    await sync(places, engine);

    npmRegistry.publish("3.0.0", { A: body("A", "updated"), B: body("B", "updated") });
    const report = await sync(places, engine);
    expect(report.ok, JSON.stringify(report.errors)).toBe(true);
    expect(report.renamed).toEqual([
      { from: "a", to: "A" },
      { from: "b", to: "B" },
    ]);
    const after = loadState(places).skills;
    expect(after.A!.addedAt).toBe(before.a!.addedAt);
    expect(after.B!.addedAt).toBe(before.b!.addedAt);
    expect(readFileSync(live("A"), "utf8")).toBe(body("a", "mine"));
    expect(skillRevisions(loadState(places))).toMatchObject([
      { name: "A", status: "retained", installed: "1.0.0", upstream: "3.0.0" },
      { name: "B", status: "review", installed: "1.0.0", upstream: "3.0.0" },
    ]);
  });

  it("does not say a locally edited skill dropped from the package is installed at the new version", async () => {
    const npmRegistry = registry();
    npmRegistry.publish("1.0.0", { a: body("a"), b: body("b", "b1") });
    const current = plan([npm()]);
    const engine = host(() => current);
    await sync(places, engine);
    expect(skillRevisions(loadState(places))).toMatchObject([
      { name: "a", installed: "1.0.0", upstream: "1.0.0" },
      { name: "b", installed: "1.0.0", upstream: "1.0.0" },
    ]);

    write(live("a"), body("a", "mine"));
    npmRegistry.publish("2.0.0", { b: body("b", "b2") });
    const report = await sync(places, engine);
    expect(readFileSync(live("a"), "utf8")).toBe(body("a", "mine"));
    expect(report.pending).toEqual([]);

    const views = skillRevisions(loadState(places));
    expect(views).toMatchObject([
      { name: "a", status: "current", installed: "1.0.0", upstream: null },
      { name: "b", status: "current", installed: "2.0.0", upstream: "2.0.0" },
    ]);
    await sync(places, engine);
    expect(skillRevisions(loadState(places))).toEqual(views);

    // A state saved before versions were kept proves nothing about the copy.
    const file = join(places.state, "state.json");
    const old = JSON.parse(readFileSync(file, "utf8"));
    for (const copy of Object.values<{ version?: string }>(old.sources.pkg.skills))
      delete copy.version;
    writeFileSync(file, JSON.stringify(old));
    expect(skillRevisions(loadState(places)).map((view) => view.installed)).toEqual([null, null]);
  });

  it("does not infer upstream for a retained skill when the replacement package has the same version", async () => {
    registry().publish("1.0.0", { a: body("a"), b: body("b", "original") });
    let current = plan([npm()]);
    const engine = host(() => current);
    expect((await sync(places, engine)).ok).toBe(true);
    write(live("a"), body("a", "mine"));

    registry("replacement").publish("1.0.0", { b: body("b", "replacement") });
    current = plan([{ ...npm(), npm: "replacement" }]);
    expect((await sync(places, engine)).ok).toBe(true);
    expect(readFileSync(live("a"), "utf8")).toBe(body("a", "mine"));
    expect(readFileSync(live("b"), "utf8")).toBe(body("b", "replacement"));
    expect(skillRevisions(loadState(places))).toMatchObject([
      { name: "a", installed: "1.0.0", upstream: null },
      { name: "b", installed: "1.0.0", upstream: "1.0.0" },
    ]);
  });

  it.each([true, false])(
    "recovers an npm publication offline (receipt present: %s)",
    async (hasReceipt) => {
      const npmRegistry = registry();
      npmRegistry.publish("1.0.0", { a: body("a", "original") });
      const engine = host(() => plan([npm()]));
      const file = join(places.state, "state.json");
      expect((await sync(places, engine)).ok).toBe(true);
      const checkpoint = readFileSync(file);

      npmRegistry.publish("2.0.0", { a: body("a", "updated") });
      expect((await sync(places, engine)).ok).toBe(true);
      writeFileSync(file, checkpoint);
      if (!hasReceipt)
        rmSync(join(places.state, "store", "pkg", "publication-paths", "a"), { recursive: true });

      const report = await sync(places, engine, { offline: true });
      expect(report.ok).toBe(true);
      expect(report.edited).toEqual([]);
      expect(readFileSync(live("a"), "utf8")).toBe(body("a", "updated"));
      expect(skillRevisions(loadState(places))).toMatchObject([
        { name: "a", installed: hasReceipt ? "2.0.0" : null, upstream: null },
      ]);
    },
  );

  it("holds the installed version while an update waits, and moves it on merge", async () => {
    const npmRegistry = registry();
    npmRegistry.publish("1.0.0", { a: body("a", "x"), b: body("b", "x") });
    const current = plan([npm("review")]);
    const engine = host(() => current);
    await sync(places, engine);
    write(live("a"), skillMd("a", "ONE (mine)", "two", "three", "x"));
    npmRegistry.publish("2.0.0", { a: body("a", "x", "y"), b: body("b", "x", "y") });
    npmRegistry.publish("3.0.0", { a: body("a", "x", "z"), b: body("b", "x", "z") });
    await sync(places, engine);
    expect(skillRevisions(loadState(places))).toMatchObject([
      { name: "a", status: "retained", installed: "1.0.0", upstream: "3.0.0" },
      { name: "b", status: "review", installed: "1.0.0", upstream: "3.0.0" },
    ]);

    const merged = await mergeSkill(places, current, "a", { editForks: recorder().editForks });
    expect(merged.conflicts).toEqual([]);
    expect(skillRevisions(loadState(places))[0]).toMatchObject({
      name: "a",
      status: "current",
      installed: "3.0.0",
      upstream: "3.0.0",
    });
  });
});

describe("npm requests of one sync", () => {
  afterEach(() => vi.unstubAllGlobals());

  const base = "https://registry.example";
  const source = (id: string, npm: string, extra: Partial<NpmSource> = {}): NpmSource => ({
    kind: "npm",
    id,
    npm,
    registry: base,
    sendToken: false,
    update: "auto",
    origin: planFile,
    ...extra,
  });

  /** A registry whose packages hold versions 1.0.0 and 2.0.0 of the skills `one` and `two`. */
  function registry(answer: (url: string, init: RequestInit) => Promise<void> | void = () => {}) {
    const requests: { url: string; token: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push({ url, token: new Headers(init.headers).get("authorization") });
      await answer(url, init);
      const [name = "", want = "", file] = url.slice(base.length + 1).split("/");
      if (file) return new Response(tarball(file));
      const version = { latest: "2.0.0", old: "1.0.0" }[want] ?? want;
      return Response.json({
        name,
        version,
        dist: {
          tarball: `${base}/${name}/-/${version}`,
          integrity: `sha512-${createHash("sha512").update(tarball(version)).digest("base64")}`,
        },
      });
    });
    return requests;
  }
  function tarball(version: string) {
    const dir = join(root, "packed", version);
    const file = join(dir, "p.tgz");
    if (!existsSync(file)) {
      for (const name of ["one", "two"])
        write(join(dir, "package", "skills", name, "SKILL.md"), skillMd(name, version));
      create({ cwd: dir, file, gzip: true, sync: true, portable: true }, ["package"]);
    }
    return new Uint8Array(readFileSync(file));
  }
  const live = (id: string, name: string) =>
    readFileSync(join(places.state, "store", id, "live", name, "SKILL.md"), "utf8");

  it("asks once for a package that several sources name", async () => {
    const requests = registry();
    const engine = host(() =>
      plan([
        source("a", "pkg", { skills: "skills/one" }),
        source("b", "pkg@latest", { registry: `${base}/`, skills: "skills/two" }),
      ]),
    );
    expect((await sync(places, engine, { dryRun: true })).ok).toBe(true);
    expect(requests.splice(0).map(({ url }) => url)).toEqual([
      `${base}/pkg/latest`,
      `${base}/pkg/-/2.0.0`,
    ]);
    expect((await sync(places, engine)).ok).toBe(true);
    expect(requests.splice(0).map(({ url }) => url)).toEqual([
      `${base}/pkg/latest`,
      `${base}/pkg/-/2.0.0`,
    ]);
    expect(live("a", "one")).toBe(skillMd("one", "2.0.0"));
    expect(live("b", "two")).toBe(skillMd("two", "2.0.0"));
    expect((await sync(places, engine)).ok).toBe(true);
    expect(requests.map(({ url }) => url)).toEqual([`${base}/pkg/latest`]);
  });

  it("keeps the token and the team URL rules of each source", async () => {
    vi.stubEnv("NPM_TOKEN", "secret");
    const requests = registry();
    const here = "http://127.0.0.1:9";
    const report = await sync(
      places,
      host(() =>
        plan([
          source("open", "pkg", { skills: "skills/one" }),
          source("signed", "pkg", { sendToken: true, skills: "skills/one" }),
          source("team", "pkg", { via: 0, skills: "skills/one" }),
          source("own", "pkg", { registry: here }),
          source("team-here", "pkg", { registry: here, via: 0 }),
        ]),
      ),
    );
    const asked = (url: string) => requests.filter((request) => request.url === url);
    expect(asked(`${base}/pkg/latest`).map(({ token }) => token)).toEqual([
      null,
      "Bearer secret",
      null,
    ]);
    expect(asked(`${here}/pkg/latest`)).toHaveLength(1);
    expect(report.sources.find(({ id }) => id === "team-here")!.error).toContain(
      "only from another machine",
    );
  });

  const count = (requests: { url: string }[], url: string) =>
    requests.filter((request) => request.url === url).length;
  const cached = () => {
    const cache = join(places.state, "cache", "npm");
    if (!existsSync(cache)) return [];
    return readdirSync(cache).flatMap((registryKey) => readdirSync(join(cache, registryKey)));
  };

  it("sends four requests at once and unpacks nothing before its source's turn", async () => {
    let running = 0;
    let most = 0;
    const first = Promise.withResolvers<void>();
    const requests = registry(async (url) => {
      most = Math.max(most, ++running);
      if (url === `${base}/a/-/2.0.0`) await first.promise;
      else await new Promise((done) => setTimeout(done, 5));
      running--;
    });
    const names = ["a", "b", "c", "d", "e", "f"];
    const sources = names.flatMap((name) => [
      source(name, name, { skills: "skills/one" }),
      source(`${name}-old`, `${name}@old`, { skills: "skills/one" }),
    ]);
    const syncing = sync(
      places,
      host(() => plan(sources)),
    );
    await vi.waitFor(() => expect(count(requests, `${base}/f/-/2.0.0`)).toBe(1));
    expect(cached()).toEqual([]);
    first.resolve();
    expect((await syncing).errors).toEqual([]);
    expect(most).toBe(4);
    for (const name of names)
      for (const version of ["1.0.0", "2.0.0"])
        expect(count(requests, `${base}/${name}/-/${version}`)).toBe(1);
    expect(live("f", "one")).toBe(skillMd("one", "2.0.0"));
    expect(live("f-old", "one")).toBe(skillMd("one", "1.0.0"));
  });

  it("downloads a version once when a later source's lookup names it first", async () => {
    const requests = registry(async (url) => {
      if (url === `${base}/pkg/latest`) await new Promise((done) => setTimeout(done, 40));
    });
    const report = await sync(
      places,
      host(() =>
        plan([
          source("tag", "pkg", { skills: "skills/one" }),
          source("pin", "pkg@2.0.0", { skills: "skills/two" }),
        ]),
      ),
    );
    expect(report.errors).toEqual([]);
    expect(count(requests, `${base}/pkg/-/2.0.0`)).toBe(1);
  });

  it.each([
    ["past the memory limit", { "content-length": String(40 * 1024 * 1024) }, false],
    ["on a slow link", undefined, true],
  ])("downloads a tarball %s again in its source's turn", async (_what, headers, slow) => {
    const requests = registry();
    const answer = globalThis.fetch;
    const letGo = Promise.withResolvers<void>();
    const url = (name: string) => `${base}/${name}/-/2.0.0`;
    vi.stubGlobal("fetch", async (asked: string, init: RequestInit) => {
      const response = await answer(asked, init);
      if (!asked.includes("/-/")) return response;
      if (asked === url("a")) {
        await letGo.promise;
        return response;
      }
      if (asked !== url("c") || count(requests, asked) > 1)
        return new Response(response.body, { headers });
      init.signal!.addEventListener("abort", () => letGo.resolve());
      if (!slow) await vi.waitFor(() => expect(count(requests, url("b"))).toBe(1));
      return new Response(
        new ReadableStream({
          start(body) {
            body.enqueue(new Uint8Array(1));
            init.signal!.addEventListener("abort", () => body.error(init.signal!.reason));
          },
        }),
        { headers },
      );
    });
    const report = await sync(
      places,
      host(() => plan(["a", "b", "c"].map((name) => source(name, name, { skills: "skills/one" })))),
    );
    expect(report.errors).toEqual([]);
    expect(["a", "b", "c"].map((name) => count(requests, url(name)))).toEqual([1, 1, 2]);
    expect(live("c", "one")).toBe(skillMd("one", "2.0.0"));
  });

  it.each([
    ["lookup", `${base}/pkg/latest`, 2, 1],
    ["tarball", `${base}/pkg/-/2.0.0`, 2, 2],
  ])("asks again after one dropped %s, then shares the answer", async (_what, drop, asked, got) => {
    let dropped = false;
    const requests = registry((url) => {
      if (url !== drop || dropped) return;
      dropped = true;
      throw new TypeError("fetch failed");
    });
    const ids = ["first", "second", "third", "fourth"];
    const report = await sync(
      places,
      host(() => plan(ids.map((id) => source(id, "pkg", { skills: "skills/one" })))),
    );
    expect(report.sources.map(({ status }) => status)).toEqual([
      "error",
      "installed",
      "installed",
      "installed",
    ]);
    expect(live("fourth", "one")).toBe(skillMd("one", "2.0.0"));
    const asks = [`${base}/pkg/latest`, `${base}/pkg/-/2.0.0`].map((url) => count(requests, url));
    expect(asks).toEqual([asked, got]);
  });

  it("keeps a second try within four lookups at a time", async () => {
    let lookups = 0;
    let most = 0;
    const requests = registry(async (url) => {
      if (url.includes("/-/")) return;
      most = Math.max(most, ++lookups);
      await new Promise((done) => setTimeout(done, url.endsWith("/gone/latest") ? 5 : 60));
      lookups--;
      if (url.endsWith("/gone/latest")) throw new TypeError("fetch failed");
    });
    const others = ["a", "b", "c", "d", "e", "f"];
    const report = await sync(
      places,
      host(() =>
        plan([
          source("gone-1", "gone"),
          source("gone-2", "gone"),
          ...others.map((name) => source(name, name, { skills: "skills/one" })),
        ]),
      ),
    );
    expect(report.sources.map(({ status }) => status)).toEqual([
      "error",
      "error",
      ...others.map(() => "installed"),
    ]);
    expect(requests.filter(({ url }) => url === `${base}/gone/latest`)).toHaveLength(2);
    expect(most).toBe(4);
  });

  it("uses an exact version an earlier tag unpacked, though its own lookup failed", async () => {
    const requests = registry((url) => {
      if (url === `${base}/pkg/2.0.0`) throw new TypeError("fetch failed");
    });
    const report = await sync(
      places,
      host(() =>
        plan([
          source("tag", "pkg", { skills: "skills/one" }),
          source("pin", "pkg@2.0.0", { skills: "skills/two" }),
        ]),
      ),
    );
    expect(report.errors).toEqual([]);
    expect(live("pin", "two")).toBe(skillMd("two", "2.0.0"));
    expect(requests).toHaveLength(3);
  });

  it("sends nothing for a source it does not fetch, or a cached exact version", async () => {
    const requests = registry();
    const sources = [
      source("a", "a", { skills: "skills/one" }),
      source("b", "b", { skills: "skills/two" }),
      source("pin", "c@1.0.0", { skills: "skills/one" }),
    ];
    const engine = host(() => plan(sources));
    await sync(places, engine);
    requests.length = 0;
    await sync(places, engine, { offline: true });
    await sync(places, engine, { offline: true, dryRun: true });
    await sync(places, engine, { only: "pin" });
    expect(requests).toEqual([]);

    const scratch = join(root, "interrupted");
    mkdirSync(scratch);
    const pointer = mergeRecoveryPointer(places, join(places.state, "store", "a", "live", "one"));
    write(pointer, scratch);
    const report = await sync(places, engine);
    expect(report.sources[0]!.error).toContain("interrupted merge");
    expect(requests.map(({ url }) => url)).toEqual([`${base}/b/latest`]);
  });

  it.each([
    ["lookup", "/latest", 4],
    ["tarball", "/-/", 8],
  ])("stops every %s, and starts no other, when the sync is stopped", async (_what, hang, sent) => {
    vi.stubEnv("TOOLKIT_SYNC_TIMEOUT_MS", "300");
    let stopped = 0;
    const requests = registry(
      (url, { signal }) =>
        new Promise((done, fail) => {
          if (!url.includes(hang)) return done();
          signal!.addEventListener("abort", () => {
            stopped++;
            fail(signal!.reason);
          });
        }),
    );
    const sources = ["a", "g", "b", "c", "d", "e", "f"].map((name, i) =>
      source(`${name}${i}`, name),
    );
    await expect(
      sync(
        places,
        host(() => plan(sources)),
      ),
    ).rejects.toThrow("while fetching a0");
    expect({ asked: requests.length, stopped }).toEqual({ asked: sent, stopped: 4 });
    expect(existsSync(join(places.state, "sync.lock"))).toBe(false);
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

it.each(["agent-skills", "skills"])(
  "keeps a failed download from the %s index, then retries it",
  async (index) => {
    const routes: Routes = new Map();
    const publish = (version: string) =>
      serveIndexV2(
        routes,
        ["alpha", "bravo"].map((name) => ({
          name,
          files: { "SKILL.md": skillMd(name, version) },
        })),
      );
    const current = plan([
      {
        kind: "index",
        id: "site",
        index: "https://site.example/",
        update: "auto",
        origin: planFile,
      },
    ]);
    const engine = host(() => current);
    const read = (name: string) => readFileSync(join(target, name, "SKILL.md"), "utf8");
    let reads = 0;
    let truncated = false;
    let alternate: Routes | undefined;
    vi.stubGlobal("fetch", (async (input) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      if (index === "skills" && path.endsWith("/agent-skills/index.json")) {
        const first: Routes = new Map();
        serveIndexV2(first, [{ name: "gone", files: { "SKILL.md": skillMd("gone") } }]);
        return new Response(String(first.get(path)!.body));
      }
      const route = (path.includes("/skills/") ? (alternate ?? routes) : routes).get(
        path.replace("/skills/", "/agent-skills/"),
      );
      if (!route) return new Response(null, { status: 404 });
      if (typeof route.body === "string") {
        if (path.endsWith(`/${index}/index.json`)) reads++;
        return new Response(route.body, { headers: { "content-type": route.type } });
      }
      if (truncated && path.endsWith("/bravo.tar.gz")) {
        // The next index drops bravo while this sync is still downloading it.
        serveIndexV2(routes, [{ name: "alpha", files: { "SKILL.md": skillMd("alpha", "v2") } }]);
        return new Response(Uint8Array.from(route.body.slice(0, 20)));
      }
      return new Response(Uint8Array.from(route.body), { headers: { "content-type": route.type } });
    }) satisfies typeof fetch);
    try {
      publish("v1");
      expect((await sync(places, engine)).ok).toBe(true);
      publish("v2");
      truncated = true;
      const cut = await sync(places, engine);
      expect(cut.ok).toBe(false);
      expect(read("alpha")).toBe(skillMd("alpha", "v2"));
      expect(read("bravo")).toBe(skillMd("bravo", "v1"));
      truncated = false;
      publish("v2");
      expect((await sync(places, engine)).ok).toBe(true);
      expect(read("bravo")).toBe(skillMd("bravo", "v2"));
      expect((await sync(places, engine)).sources[0]?.status).toBe("unchanged");
      expect(reads).toBe(4);

      if (index === "agent-skills") {
        const fallback: Routes = new Map();
        serveIndexV2(fallback, [{ name: "alpha", files: { "SKILL.md": skillMd("alpha", "v3") } }]);
        serveIndexV2(routes, [{ name: "bravo", files: { "SKILL.md": skillMd("bravo", "v3") } }]);
        routes.delete("/.well-known/agent-skills/bravo.tar.gz");
        alternate = fallback;
        const partial = await sync(places, engine);
        expect(read("alpha")).toBe(skillMd("alpha", "v3"));
        expect(read("bravo")).toBe(skillMd("bravo", "v2"));
        expect(partial.ok).toBe(false);

        const site = current.sources[0]!;
        if (site.kind !== "index") throw new Error("expected an index source");
        site.update = "review";
        serveIndexV2(
          routes,
          ["alpha", "bravo", "charlie"].map((name) => ({
            name,
            files: { "SKILL.md": skillMd(name, name === "alpha" ? "v3" : "v2") },
          })),
        );
        const pending = (await sync(places, engine)).sources[0]!.pending;
        expect(pending.map(({ skill }) => skill)).toEqual(["charlie"]);
        serveIndexV2(routes, [
          { name: "charlie", files: { "SKILL.md": skillMd("charlie", "v3") } },
        ]);
        routes.delete("/.well-known/agent-skills/charlie.tar.gz");
        const retry = await sync(places, engine);
        expect(retry.sources[0]!.pending).toContainEqual(pending[0]);
        expect(retry.ok).toBe(false);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

describe("a digest-bearing index", () => {
  const routes: Routes = new Map();
  let asked: string[];
  let current: Plan;
  let site: Extract<Source, { kind: "index" }>;

  beforeEach(() => {
    routes.clear();
    asked = [];
    site = {
      kind: "index",
      id: "site",
      index: "https://site.example/",
      update: "auto",
      origin: planFile,
    };
    current = plan([site]);
    vi.stubGlobal("fetch", (async (input) => {
      const { pathname } = new URL(input instanceof Request ? input.url : input.toString());
      asked.push(pathname);
      const route = routes.get(pathname);
      if (!route) return new Response(null, { status: 404 });
      return new Response(
        typeof route.body === "string" ? route.body : Uint8Array.from(route.body),
        { headers: { "content-type": route.type } },
      );
    }) satisfies typeof fetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const publish = (skills: Record<string, string>) => {
    routes.clear();
    serveIndexV2(
      routes,
      Object.entries(skills).map(([name, text]) => ({
        name,
        files: { "SKILL.md": skillMd(name, text) },
      })),
    );
  };
  const indexPath = "/.well-known/agent-skills/index.json";
  /** Runs a sync and gives its source's result and the archives it downloaded. */
  const run = async (options?: Parameters<typeof sync>[2]) => {
    asked.length = 0;
    const report = await sync(
      places,
      host(() => current),
      options,
    );
    return {
      report,
      source: report.sources[0]!,
      archives: asked
        .filter((path) => path.endsWith(".tar.gz"))
        .map((path) => basename(path, ".tar.gz"))
        .sort(),
    };
  };
  const read = (name: string) => readFileSync(join(target, name, "SKILL.md"), "utf8");
  const live = (name: string) => join(places.state, "store", "site", "live", name);
  const three = { alpha: "v1", bravo: "v1", charlie: "v1" };

  it("reads only the index when nothing changed", async () => {
    publish(three);
    expect((await run()).archives).toEqual(["alpha", "bravo", "charlie"]);
    const again = await run();
    expect(asked).toEqual([indexPath, "/.well-known/skills/index.json"]);
    expect(again.source).toMatchObject({ status: "unchanged", changed: [], warnings: [] });
    expect(again.report.ok).toBe(true);
    expect(again.report.skills.total).toBe(3);
  });

  it("downloads only a skill that changed or was added, and drops one that was removed", async () => {
    publish(three);
    await run();
    publish({ ...three, bravo: "v2" });
    const changed = await run();
    expect(changed.archives).toEqual(["bravo"]);
    expect(changed.source).toMatchObject({ updated: ["bravo"], changed: ["bravo/SKILL.md"] });
    expect(read("bravo")).toBe(skillMd("bravo", "v2"));

    publish({ ...three, bravo: "v2", delta: "v1" });
    const added = await run();
    expect(added.archives).toEqual(["delta"]);
    expect(added.source.added).toEqual(["delta"]);

    publish({ alpha: "v1", delta: "v1" });
    const removed = await run();
    expect(removed.archives).toEqual([]);
    expect(removed.source.removed.sort()).toEqual(["bravo", "charlie"]);
    expect(existsSync(join(target, "bravo"))).toBe(false);
  });

  it("downloads again what the store or state.json lost", async () => {
    publish(three);
    await run();
    rmSync(live("alpha"), { recursive: true });
    expect((await run()).archives).toEqual(["alpha"]);
    expect(read("alpha")).toBe(skillMd("alpha", "v1"));
    rmSync(join(places.state, "state.json"));
    expect((await run()).archives).toEqual(["alpha", "bravo", "charlie"]);
    expect((await run()).archives).toEqual([]);
  });

  it("still reports a local edit, and keeps it from an update until merge", async () => {
    publish(three);
    await run();
    writeFileSync(join(live("alpha"), "SKILL.md"), skillMd("alpha", "v1", "", "", "", "mine"));
    const edited = await run();
    expect(edited.archives).toEqual([]);
    expect(edited.source.edited).toEqual([{ skill: "alpha", files: ["SKILL.md"] }]);

    publish({ ...three, alpha: "v2" });
    for (let i = 0; i < 2; i++) {
      const held = await run();
      expect(held.archives).toEqual(["alpha"]);
      expect(held.source.pending).toMatchObject([{ skill: "alpha", reason: "edited" }]);
    }
    await mergeSkill(places, current, "alpha", {
      editForks: () => {
        throw new Error("no fork");
      },
    });
    // The merge base is v2 now, so v1's archive no longer stands for it.
    publish(three);
    expect((await run()).archives).toEqual(["alpha"]);
  });

  it("downloads an update that waits for review every time", async () => {
    site.update = "review";
    publish(three);
    await run();
    publish({ ...three, alpha: "v2" });
    for (let i = 0; i < 2; i++) {
      const held = await run();
      expect(held.archives).toEqual(["alpha"]);
      expect(held.source).toMatchObject({ status: "review", pending: [{ skill: "alpha" }] });
    }
    expect((await run({ apply: "site" })).source.updated).toEqual(["alpha"]);
    expect((await run()).archives).toEqual([]);
  });

  it("repeats the warning of an archive that never matches its digest", async () => {
    publish(three);
    await run();
    const old = routes.get("/.well-known/agent-skills/alpha.tar.gz")!;
    publish({ ...three, alpha: "v2" });
    routes.set("/.well-known/agent-skills/alpha.tar.gz", old);
    for (let i = 0; i < 2; i++) {
      const cut = await run();
      expect(cut.archives).toEqual(["alpha"]);
      expect(cut.report.ok).toBe(true);
      expect(cut.source.warnings).toEqual([
        expect.stringMatching(/"alpha" does not match the digest .* keeps its last good copy/),
      ]);
      expect(cut.report.skills.total).toBe(3);
    }
    publish({ ...three, alpha: "v2" });
    expect((await run()).source.updated).toEqual(["alpha"]);
  });

  it("downloads a skill left out by exclude once, and again when it is chosen", async () => {
    site.exclude = ["alpha"];
    publish(three);
    await run();
    expect((await run()).archives).toEqual([]);
    delete site.exclude;
    const chosen = await run();
    expect(chosen.archives).toEqual(["alpha"]);
    expect(chosen.source.added).toEqual(["alpha"]);
    site.include = ["alpha", "missing"];
    await run();
    const included = await run();
    expect(included.archives).toEqual([]);
    expect(included.source.warnings).toEqual([expect.stringContaining('include names "missing"')]);
  });

  it("does not turn to the next index for unchanged skills", async () => {
    publish(three);
    await run();
    const next: Routes = new Map();
    serveIndexV2(next, [{ name: "other", files: { "SKILL.md": skillMd("other", "v1") } }]);
    for (const [path, route] of next) routes.set(path.replace("/agent-skills/", "/skills/"), route);
    routes.delete("/.well-known/agent-skills/alpha.tar.gz");
    const again = await run();
    expect(again.archives).toEqual([]);
    expect(again.report.skills.total).toBe(3);
  });

  it("does not take a skill of the next index for one from an archive it could not unpack", async () => {
    const broken = Buffer.from("not an archive");
    const digest = `sha256:${createHash("sha256").update(broken).digest("hex")}`;
    publish({ alpha: "v1" });
    const index = routes.get(indexPath)!;
    const body: { skills: { name: string }[] } = JSON.parse(String(index.body));
    routes.set(indexPath, {
      ...index,
      body: JSON.stringify({ ...body, skills: [{ ...body.skills[0], digest }] }),
    });
    routes.set("/.well-known/agent-skills/alpha.tar.gz", { ...index, body: broken });
    routes.set("/.well-known/skills/index.json", {
      ...index,
      body: JSON.stringify({
        skills: ["alpha", "other"].map((name) => ({
          name,
          description: name,
          files: ["SKILL.md"],
        })),
      }),
    });
    for (const name of ["alpha", "other"])
      routes.set(`/.well-known/skills/${name}/SKILL.md`, {
        type: "text/plain",
        body: skillMd(name, "v1"),
      });
    for (let i = 0; i < 2; i++) expect((await run()).report.skills.total).toBe(2);
  });

  it("downloads every archive of an index that lists one name or one file twice", async () => {
    publish(three);
    const index = routes.get(indexPath)!;
    const body: { skills: { name: string }[] } = JSON.parse(String(index.body));
    routes.set(indexPath, {
      ...index,
      body: JSON.stringify({ ...body, skills: [...body.skills, body.skills[0]] }),
    });
    const first = await run();
    const again = await run();
    expect(again.archives).toEqual(first.archives);
    expect(again.source.warnings).toEqual(first.source.warnings);
  });

  it("writes nothing in a dry run", async () => {
    publish(three);
    await run();
    publish({ ...three, alpha: "v2" });
    const state = join(places.state, "state.json");
    const before = readFileSync(state, "utf8");
    const dry = await run({ dryRun: true });
    expect(dry.archives).toEqual(["alpha"]);
    expect(dry.source.updated).toEqual(["alpha"]);
    expect(readFileSync(state, "utf8")).toBe(before);
    expect(read("alpha")).toBe(skillMd("alpha", "v1"));
  });
});

describe("the index sites of one sync", () => {
  const sites = new Map<string, Routes>();
  let asked: string[];
  let answer: (site: string, signal: AbortSignal | null | undefined) => Promise<void> | void;

  beforeEach(() => {
    sites.clear();
    asked = [];
    answer = () => {};
    vi.stubGlobal("fetch", (async (input, init) => {
      const { hostname, pathname } = new URL(
        input instanceof Request ? input.url : input.toString(),
      );
      const site = hostname.replace(".example", "");
      asked.push(`${site}${pathname}`);
      await answer(site, init?.signal);
      const route = sites.get(site)?.get(pathname);
      if (!route) return new Response(null, { status: 404 });
      return new Response(
        typeof route.body === "string" ? route.body : Uint8Array.from(route.body),
        { headers: { "content-type": route.type } },
      );
    }) satisfies typeof fetch);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const publish = (site: string, text: string, extra: Record<string, Buffer> = {}) => {
    const routes: Routes = new Map();
    const names = ["shared", site];
    serveIndexV2(
      routes,
      names.map((name) => ({ name, files: { "SKILL.md": skillMd(name, text), ...extra } })),
    );
    sites.set(site, routes);
  };
  const engine = (...ids: string[]) =>
    host(() =>
      plan(
        ids.map((id) => ({
          kind: "index",
          id,
          index: `https://${id}.example/`,
          update: "auto",
          origin: planFile,
        })),
      ),
    );
  const indexOf = (site: string) => `${site}/.well-known/agent-skills/index.json`;
  const asks = (path: string) => asked.filter((each) => each === path).length;

  it("reads four sites at once, asks a failed one no more, and applies them in plan order", async () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    for (const id of ids) publish(id, id);
    const reading = new Map<string, number>();
    let most = 0;
    answer = async (site) => {
      reading.set(site, (reading.get(site) ?? 0) + 1);
      most = Math.max(most, [...reading.values()].filter(Boolean).length);
      // The first site answers last, and the second never does.
      await new Promise((done) => setTimeout(done, site === "a" ? 40 : 10));
      reading.set(site, reading.get(site)! - 1);
      if (site === "b") throw new Error("connection dropped");
    };
    const report = await sync(places, engine(...ids));
    expect(most).toBe(4);
    expect(new Set(asked).size).toBe(asked.length);
    expect(report.sources.map(({ id, status }) => `${id} ${status}`)).toEqual([
      "a installed",
      "b error",
      ...["c", "d", "e", "f"].map((id) => `${id} installed`),
    ]);
    expect(report.shadowed.map(({ winner, loser }) => `${winner} ${loser}`)).toEqual(
      ["c", "d", "e", "f"].map((id) => `a ${id}`),
    );
    expect(readFileSync(join(target, "shared", "SKILL.md"), "utf8")).toBe(skillMd("shared", "a"));
  });

  it("reads a site again when its turn finds that a skipped archive is needed", async () => {
    for (const id of ["a", "b"]) publish(id, "v1");
    expect((await sync(places, engine("a", "b"))).ok).toBe(true);
    // As a publication leaves them when the sync is killed before it saves the state.
    for (const part of ["live", "base"])
      writeFileSync(
        join(places.state, "store", "b", part, "b", "SKILL.md"),
        skillMd("b", "other version"),
      );
    asked.length = 0;
    const slow = ["c", "d", "e", "f"];
    for (const id of slow) publish(id, id);
    const reading = new Set<string>();
    let most = 0;
    answer = async (site) => {
      reading.add(site);
      most = Math.max(most, reading.size);
      if (slow.includes(site)) await new Promise((done) => setTimeout(done, 50));
      reading.delete(site);
    };
    expect((await sync(places, engine("a", "b", ...slow))).ok).toBe(true);
    expect(most).toBeLessThanOrEqual(4);
    expect(asked.filter((path) => /^[ab]\/.*\.tar\.gz$/.test(path))).toEqual([
      "b/.well-known/agent-skills/b.tar.gz",
    ]);
    expect(readFileSync(join(target, "b", "SKILL.md"), "utf8")).toBe(skillMd("b", "v1"));
  });

  it("asks one origin for no more than eight files at once", async () => {
    publish("slow", "slow");
    const routes: Routes = new Map();
    serveIndexV2(
      routes,
      Array.from({ length: 12 }, (_, i) => ({
        name: `skill-${i}`,
        files: { "SKILL.md": skillMd(`skill-${i}`, "one") },
      })),
    );
    for (const [path, route] of [...routes])
      for (const id of ["x", "y", "z"]) routes.set(`/${id}${path}`, route);
    sites.set("one", routes);
    let running = 0;
    let most = 0;
    answer = async (site) => {
      if (site === "slow") return new Promise((done) => setTimeout(done, 40));
      most = Math.max(most, ++running);
      await new Promise((done) => setTimeout(done, 5));
      running--;
    };
    const source = (id: string, url: string) =>
      ({ kind: "index", id, index: url, update: "auto", origin: planFile }) as const;
    const report = await sync(
      places,
      host(() =>
        plan([
          source("slow", "https://slow.example/"),
          ...["x", "y", "z"].map((id) => source(id, `https://one.example/${id}/`)),
        ]),
      ),
    );
    expect(report.errors).toEqual([]);
    expect(most).toBe(8);
  });

  it("does not blame a site for the time this process was blocked", async () => {
    vi.stubEnv("TOOLKIT_FETCH_WAIT_MS", "200");
    const timeout = vi.spyOn(AbortSignal, "timeout");
    for (const id of ["a", "b"]) publish(id, id);
    let blocked = false;
    answer = async (site, signal) => {
      if (site !== "b" || blocked) return;
      blocked = true;
      // The answer arrives while another source's turn hashes or unpacks, and is read only after.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      await new Promise((done) => setImmediate(done));
      signal?.throwIfAborted();
    };
    const report = await sync(places, engine("a", "b"));
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    // The limit `skills` puts on finding an index does not count that time either.
    expect(timeout).not.toHaveBeenCalledWith(10_000);
  });

  it("leaves a site for its turn when those read ahead hold too much", async () => {
    const ids = ["a", "b", "c", "d"];
    // Two skills of 12 MB unpacked in each site: three sites are past the limit together.
    for (const id of ids) publish(id, id, { "data.txt": Buffer.alloc(12 * 1024 * 1024) });
    const late = Promise.withResolvers<void>();
    // The first site answers only once a later one was given up.
    answer = (site, signal) => {
      if (site === "a") return late.promise;
      signal?.addEventListener("abort", () => late.resolve(), { once: true });
    };
    const report = await sync(places, engine(...ids));
    expect(report.errors).toEqual([]);
    expect(report.sources.map(({ status }) => status)).toEqual(ids.map(() => "installed"));
    expect(Math.max(...ids.map((id) => asks(indexOf(id))))).toBe(2);
  });

  it("stops every read when the sync is stopped", async () => {
    vi.stubEnv("TOOLKIT_SYNC_TIMEOUT_MS", "200");
    const ids = ["a", "b", "c", "d", "e"];
    let stopped = 0;
    answer = (_, signal) =>
      new Promise((_done, fail) => {
        const stop = () => {
          stopped++;
          fail(new Error("stopped"));
        };
        if (signal?.aborted) stop();
        else signal?.addEventListener("abort", stop, { once: true });
      });
    await expect(sync(places, engine(...ids))).rejects.toThrow("was stopped after 0.2 s");
    expect(stopped).toBe(asked.length);
    expect(asks(indexOf("d"))).toBe(1);
    expect(asked.some((path) => path.startsWith("e/"))).toBe(false);
  });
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

it.each([
  ["codex", "SessionStart", undefined],
  ["gemini-cli", "SessionStart", undefined],
  ["cursor", "stop", undefined],
  ["codex", "SessionStart", "x-custom-owner"],
  ["gemini-cli", "SessionStart", "x-custom-owner"],
  ["cursor", "stop", "x-custom-owner"],
] as const)(
  "keeps and prunes installed %s %s hooks (owner override: %s)",
  async (agent, event, override) => {
    const at = override ? Object.freeze({ ...places, legacyHookMark: override }) : places;
    const folder = join(root, "definitions");
    const agentHome = join(home, `.${agent}`);
    const file = join(agentHome, agent === "gemini-cli" ? "settings.json" : "hooks.json");
    const item = (command: string) =>
      agent === "cursor" ? { command } : { hooks: [{ type: "command", command }] };
    const desired = item("echo managed");
    const user = item("echo user");
    const installed = {
      [override ?? `x-hook-owner:${PROGRAM}`]: "defs",
      ...desired,
      ...(agent === "codex" ? {} : { [`${PROGRAM}Slot`]: 0 }),
    };
    const snapshot = JSON.stringify({ hooks: { [event]: [user, installed] } });
    const definition = join(folder, "hooks.json");
    write(definition, JSON.stringify({ hooks: { [event]: [desired] } }));
    write(file, snapshot);
    const id = `agentHooks/${agent}/defs/${event}/0`;
    write(
      join(at.state, "state.json"),
      JSON.stringify({
        version: 1,
        sources: {},
        skills: {},
        entries: {
          [id]: { file, key: `hooks.${event}`, source: "defs", hash: hashValue(installed) },
        },
      }),
    );
    const current = plan([
      { ...local("defs", folder), files: { agentHooks: { [agent]: "hooks.json" } } },
    ]);
    current.root.agents = [agent];
    const engine: SyncHost = {
      ...host(() => current),
      targets: async () => [{ dir: target, agents: [agent] }],
      kinds: {
        [agent]: {
          home: () => agentHome,
          agentHooks:
            agent === "codex"
              ? { style: "file", file: () => file }
              : { style: "entries", file: () => file, format: "json" },
        },
      },
    };

    const kept = await sync(at, engine);
    expect(kept.ok).toBe(true);
    expect(kept.entries).toMatchObject({
      added: [],
      updated: [],
      removed: [],
      held: [],
      review: [],
    });
    expect(readFileSync(file, "utf8")).toBe(snapshot);

    write(definition, JSON.stringify({ hooks: {} }));
    const pruned = await sync(at, engine);
    expect(pruned.ok).toBe(true);
    expect(pruned.entries).toMatchObject({ removed: [id], review: [] });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ hooks: { [event]: [user] } });
  },
);

it.each([
  {
    name: "a missing file",
    seed: { version: 1 },
    before: undefined,
    after: `{
  "version": 1,
  "hooks": {
    "stop": [
      {
        "x-hook-owner:toolkit": "defs",
        "command": "a",
        "toolkitSlot": 0
      },
      {
        "x-hook-owner:toolkit": "defs",
        "command": "b",
        "toolkitSlot": 1
      }
    ]
  }
}
`,
  },
  {
    name: "a file seeded with a stop hook",
    seed: { hooks: { stop: [{ command: "default" }] } },
    before: undefined,
    after: `{
  "hooks": {
    "stop": [
      {
        "x-hook-owner:toolkit": "defs",
        "command": "a",
        "toolkitSlot": 0
      },
      {
        "x-hook-owner:toolkit": "defs",
        "command": "b",
        "toolkitSlot": 1
      },
      {
        "command": "default"
      }
    ]
  }
}
`,
  },
  {
    name: "a file on one line",
    before: `{ "hooks": { "preToolUse": [{ "command": "user" }] } }`,
    after: `{ "hooks": { "preToolUse": [{ "command": "user" }], "stop": [{ "x-hook-owner:toolkit": "defs", "command": "a", "toolkitSlot": 0 }, { "x-hook-owner:toolkit": "defs", "command": "b", "toolkitSlot": 1 }] } }`,
  },
  {
    name: "a file with comments",
    before: `{
  "hooks": {
    "preToolUse": [{ "command": "user" }], // mine
  },
}
`,
    after: `{
  "hooks": {
    "preToolUse": [{ "command": "user" }], // mine
    "stop": [
      {
        "x-hook-owner:toolkit": "defs",
        "command": "a",
        "toolkitSlot": 0
      },
      {
        "x-hook-owner:toolkit": "defs",
        "command": "b",
        "toolkitSlot": 1
      }
    ],
  },
}
`,
  },
])("adds a new event's hooks in order to $name", async ({ seed, before, after }) => {
  const folder = join(root, "definitions");
  const agentHome = join(home, ".cursor");
  const file = join(agentHome, "hooks.json");
  const stop = [{ command: "a" }, { command: "b" }];
  write(join(folder, "hooks.json"), JSON.stringify({ hooks: { stop } }));
  if (before !== undefined) write(file, before);
  const current = plan([
    { ...local("defs", folder), files: { agentHooks: { cursor: "hooks.json" } } },
  ]);
  current.root.agents = ["cursor"];
  const report = await sync(places, {
    ...host(() => current),
    targets: async () => [{ dir: target, agents: ["cursor"] }],
    kinds: {
      cursor: {
        home: () => agentHome,
        agentHooks: { style: "entries", file: () => file, format: "jsonc", seed },
      },
    },
  });
  expect(report.errors).toEqual([]);
  expect(report.entries?.added).toEqual([
    "agentHooks/cursor/defs/stop/0",
    "agentHooks/cursor/defs/stop/1",
  ]);
  expect(readFileSync(file, "utf8")).toBe(after);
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

/** Three local sources with one skill each, and a hook on the second. */
function threeSources() {
  const ids = ["one", "two", "three"];
  const file = (id: string) => join(root, id, "skills", id, "SKILL.md");
  for (const id of ids) write(file(id), skillMd(id, "before"));
  const current = plan(
    ids.map((id) => local(id, join(root, id))),
    { hooks: [{ name: "changed", run: "echo changed", on: ["two:**"] }] },
  );
  return { ids, file, engine: host(() => current) };
}

it("writes state.json once when a sync changes nothing", async () => {
  const { ids, engine } = threeSources();
  expect((await sync(places, engine)).ok).toBe(true);
  const before = loadState(places);
  const rename = vi.spyOn(fs, "renameSync");
  syncBuiltinESMExports();
  let saves: number;
  try {
    expect((await sync(places, engine)).ok).toBe(true);
    saves = rename.mock.calls.filter(([, to]) => to === join(places.state, "state.json")).length;
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }
  expect(saves).toBe(1);
  const after = loadState(places);
  for (const id of ids)
    expect(after.sources[id]!.fetchedAt! > before.sources[id]!.fetchedAt!, id).toBe(true);
});

describe("standalone forks of one repository", () => {
  const names = ["a", "b", "c"];
  const skillFile = (name: string) => `skills/${name}/SKILL.md`;
  const skills = (body: string) =>
    Object.fromEntries(names.map((name) => [skillFile(name), skillMd(name, body)]));

  /** How many fetches of a default branch git traced. */
  const fetches = (trace: string) =>
    readFileSync(trace, "utf8")
      .split("\n")
      .filter((line) => line.includes('"event":"start"') && line.includes("+HEAD:refs/")).length;

  /** Forks of one repository, each with the base it was made at, and a sync that counts fetches. */
  function forked(from: string, bases: string[]) {
    const personal = join(root, "personal");
    for (const name of names) write(join(personal, skillFile(name)), skillMd(name, "mine"));
    const forks = Object.fromEntries(
      names.map((name, i) => [
        name,
        { from, path: `skills/${name}`, base: bases[i]!, upstream: "git" as const },
      ]),
    );
    const engine = host(() => plan([local("personal", personal, true)], { forks }));
    let runs = 0;
    const run = async (options?: Parameters<typeof sync>[2]) => {
      const trace = join(root, `trace-${runs++}`);
      write(trace, "");
      vi.stubEnv("GIT_TRACE2_EVENT", trace);
      const report = await sync(places, engine, options);
      return {
        fetches: fetches(trace),
        updated: report.pending.map((entry) => entry.skill),
        warnings: report.warnings.filter((warning) => warning.includes("changed upstream")),
      };
    };
    return { forks, run };
  }

  it("fetches the default branch once a sync, and compares each fork with its own base", async () => {
    const vendor = upstream("vendor", skills("one"));
    const bases = [vendor.head()];
    vendor.commit({ [skillFile("a")]: skillMd("a", "two") });
    bases.push(vendor.head());
    vendor.commit({ [skillFile("b")]: skillMd("b", "two") });
    bases.push(vendor.head());
    const { forks, run } = forked(vendor.url, bases);

    expect(await run()).toEqual({ fetches: 1, updated: ["a", "b"], warnings: [] });
    expect(await run()).toEqual({ fetches: 1, updated: [], warnings: [] });

    vendor.commit({ [skillFile("c")]: skillMd("c", "two") });
    expect(await run({ offline: true })).toEqual({ fetches: 0, updated: [], warnings: [] });
    expect(await run()).toEqual({ fetches: 1, updated: ["c"], warnings: [] });
    const upstreamNow = vendor.head();
    expect(loadState(places).forks).toMatchObject({
      a: { base: bases[0], upstream: upstreamNow, files: ["SKILL.md"] },
      b: { base: bases[1], upstream: upstreamNow, files: ["SKILL.md"] },
      c: { base: bases[2], upstream: upstreamNow, files: ["SKILL.md"] },
    });

    // Another spelling of the URL has a cache entry of its own.
    forks.b!.from = `${vendor.url}/`;
    expect(await run()).toEqual({ fetches: 2, updated: [], warnings: [] });
  });

  // The transport is a shell script.
  it.skipIf(process.platform === "win32")(
    "recovers from a dropped connection, and stops when the sync does",
    async () => {
      const vendor = upstream("vendor", skills("one"));
      const base = vendor.head();
      // This transport speaks git's first protocol, which serves a commit no branch is at only when told to.
      git(vendor.url, "config", "uploadpack.allowAnySHA1InWant", "true");
      const transport = join(root, "transport");
      const drop = join(root, "drop");
      const hang = join(root, "hang");
      writeFileSync(
        transport,
        `#!/bin/sh
if [ -e '${hang}' ]; then exec sleep 60; fi
if [ -e '${drop}' ]; then rm '${drop}'; exit 1; fi
exec git-upload-pack '${vendor.url}'
`,
        { mode: 0o755 },
      );
      vi.stubEnv("GIT_SSH_COMMAND", transport);
      vi.stubEnv("GIT_SSH_VARIANT", "simple");
      const { run } = forked("ssh://git@example.test/vendor", [base, base, base]);
      vendor.commit(skills("two"));

      write(drop, "");
      expect(await run()).toEqual({ fetches: 2, updated: names, warnings: [] });

      const before = loadState(places).forks;
      vendor.commit(skills("three"));
      write(hang, "");
      vi.stubEnv("TOOLKIT_SYNC_TIMEOUT_MS", "5000");
      await expect(run()).rejects.toThrow();
      expect(fetches(join(root, "trace-1"))).toBe(1);
      expect(loadState(places).forks).toEqual(before);

      rmSync(hang);
      vi.stubEnv("TOOLKIT_SYNC_TIMEOUT_MS", undefined);
      expect(await run()).toEqual({ fetches: 1, updated: ["a", "b", "c"], warnings: [] });
    },
  );
});

// The transport is a shell script.
describe.skipIf(process.platform === "win32")("forks of several repositories", () => {
  const repositories = ["a", "b", "c", "d", "e", "f"];
  const names = [...repositories, ...repositories.map((name) => `${name}2`)];

  /** Two forks of each repository, over a transport that runs `script` with the repository in `$repo`. */
  function forked(script: string) {
    const personal = join(root, "personal");
    const forks: NonNullable<Plan["root"]["forks"]> = {};
    const vendors = Object.fromEntries(
      repositories.map((repo) => {
        const files = [repo, `${repo}2`].map((name) => [`skills/${name}/SKILL.md`, skillMd(name)]);
        const vendor = upstream(repo, Object.fromEntries(files));
        git(vendor.url, "config", "uploadpack.allowAnySHA1InWant", "true");
        return [repo, vendor];
      }),
    );
    for (const name of names) {
      write(join(personal, "skills", name, "SKILL.md"), skillMd(name));
      const repo = name[0]!;
      const from = `ssh://git@example.test/${repo}`;
      const base = vendors[repo]!.head();
      forks[name] = { from, path: `skills/${name}`, base, upstream: "git" };
    }
    const update = (body: string) => {
      for (const repo of repositories)
        vendors[repo]!.commit({
          [`skills/${repo}/SKILL.md`]: skillMd(repo, body),
          [`skills/${repo}2/SKILL.md`]: skillMd(`${repo}2`, body),
        });
    };
    const urls = repositories.map((repo) => `${repo}) url='${vendors[repo]!.url}';;`).join("\n");
    const transport = join(root, "transport");
    writeFileSync(
      transport,
      `#!/bin/sh\nfor last; do :; done\nrepo=\${last%\\'}; repo=\${repo##*/}\ncase $repo in\n${urls}\nesac\n${script}\nexec git-upload-pack "$url"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("GIT_SSH_COMMAND", transport);
    vi.stubEnv("GIT_SSH_VARIANT", "simple");
    const engine = host(() => plan([local("personal", personal, true)], { forks }));
    return { forks, update, run: () => sync(places, engine) };
  }

  it("checks up to four at once and reports in the plan's order", async () => {
    const log = join(root, "log");
    // The first repository answers last.
    const { update, run } = forked(
      `echo "start $repo" >> '${log}'\ntrap 'echo "end $repo" >> '"'${log}'" EXIT\nif [ $repo = a ]; then sleep 1; else sleep 0.3; fi\ngit-upload-pack "$url"\nexit`,
    );
    update("two");
    const report = await run();
    expect(report.warnings).toEqual([]);
    expect(report.pending.map(({ skill }) => skill)).toEqual(names);
    expect(Object.keys(loadState(places).forks!)).toEqual(names);
    const live: string[] = [];
    let most = 0;
    for (const line of readFileSync(log, "utf8").trim().split("\n")) {
      const [event, repo] = line.split(" ") as [string, string];
      if (event === "start") {
        expect(live).not.toContain(repo);
        live.push(repo);
      } else live.splice(live.indexOf(repo), 1);
      most = Math.max(most, live.length);
    }
    expect(most).toBe(4);
  });

  it("looks up a missing abbreviated base once for both forks", async () => {
    const log = join(root, "log");
    const { forks, run } = forked(`if [ "$repo" = a ]; then echo a >> '${log}'; fi`);
    for (const name of ["a", "a2"]) forks[name] = { ...forks[name]!, base: "deadbeefdead" };
    expect((await run()).warnings).toHaveLength(2);
    // Git asks for HEAD, then the short ref, then the history to resolve it.
    expect(readFileSync(log, "utf8")).toBe("a\n".repeat(3));
  });

  it.each([
    ["tries a repository that refuses once more", "", 2],
    ["asks a slow failing repository once", "sleep 1.5; ", 1],
  ])("%s, and keeps what was found before", async (_, wait, asked) => {
    const log = join(root, "log");
    const down = join(root, "down");
    const { update, run } = forked(
      `if [ -e '${down}' ] && [ $repo = b ]; then echo "$repo" >> '${log}'; ${wait}exit 1; fi`,
    );
    update("two");
    await run();
    const before = loadState(places).forks!;

    update("three");
    write(down, "");
    const failed = await run();
    expect(readFileSync(log, "utf8")).toBe("b\n".repeat(hasControllingTerminal() ? 2 : asked));
    expect(failed.warnings).toEqual(
      ["b", "b2"].map((name) => expect.stringContaining(`whether ${name} changed upstream`)),
    );
    expect(failed.pending.map(({ skill }) => skill)).toEqual(
      names.filter((name) => !name.startsWith("b")),
    );
    const after = loadState(places).forks!;
    expect([after.b, after.b2]).toEqual([before.b, before.b2]);

    rmSync(down);
    expect((await run()).pending.map(({ skill }) => skill)).toEqual(["b", "b2"]);
  });

  it("stops every fetch when the sync does", async () => {
    const pids = join(root, "pids");
    const { run } = forked(`echo $$ >> '${pids}'\nexec sleep 60`);
    vi.stubEnv("TOOLKIT_SYNC_TIMEOUT_MS", "3000");
    await expect(run()).rejects.toThrow("the sync was stopped");
    const started = readFileSync(pids, "utf8").trim().split("\n").map(Number);
    expect(started).toHaveLength(4);
    await vi.waitFor(() => {
      for (const pid of started) expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    });
    const cache = join(places.state, "cache", "forks");
    expect(readdirSync(cache)).toEqual([]);
  });
});

describe("a repository named by the root and a team manifest", () => {
  const names = ["a", "b", "c", "d"];
  const skillFile = (name: string) => `skills/${name}/SKILL.md`;
  const skills = (line: string) =>
    Object.fromEntries(names.map((name) => [skillFile(name), skillMd(name, line)]));
  const sourcesOf = (url: string, team: string[]) =>
    names.map((name): GitSource => ({
      ...vendored(name, url),
      skills: `skills/${name}`,
      ...(team.includes(name) ? { via: 0 } : {}),
    }));
  const failed = (report: Report) =>
    report.sources.filter(({ status }) => status === "error").map(({ id }) => id);

  // The transport is a shell script.
  it.skipIf(process.platform === "win32")(
    "is fetched once for each policy, and again after a failed fetch",
    async () => {
      const vendor = upstream("vendor", skills("one"));
      const transport = join(root, "transport");
      const drop = join(root, "drop");
      const log = join(root, "log");
      writeFileSync(
        transport,
        `#!/bin/sh
echo fetch >> '${log}'
if [ -e '${drop}.retry' ]; then rm '${drop}.retry'; exit 1; fi
if [ -e '${drop}' ]; then rm '${drop}'; exit 1; fi
exec git-upload-pack '${vendor.url}'
`,
        { mode: 0o755 },
      );
      vi.stubEnv("GIT_SSH_COMMAND", transport);
      vi.stubEnv("GIT_SSH_VARIANT", "simple");
      const run = async (team: string[]) => {
        write(log, "");
        const sources = sourcesOf("ssh://git@example.test/vendor", team);
        const report = await sync(
          places,
          host(() => plan(sources)),
        );
        const fetches = readFileSync(log, "utf8").split("\n").filter(Boolean).length;
        return { fetches, failed: failed(report), updated: report.skills.updated };
      };

      // The root's fetch skipped the team check, so the first team source fetches again.
      expect(await run(["b", "d"])).toEqual({ fetches: 2, failed: [], updated: [] });
      vendor.commit(skills("two"));
      expect(await run(["b", "d"])).toEqual({ fetches: 2, failed: [], updated: names });
      // A team source's fetch passed it, so it serves every source.
      vendor.commit(skills("three"));
      expect(await run(["a", "c"])).toEqual({ fetches: 1, failed: [], updated: names });

      vendor.commit(skills("four"));
      // A controlling terminal gives the first source a foreground retry.
      const retries = hasControllingTerminal() ? 1 : 0;
      write(drop, "");
      if (retries) write(`${drop}.retry`, "");
      expect(await run(["a", "c"])).toEqual({
        fetches: 3 + retries,
        failed: ["a"],
        updated: ["b", "c", "d"],
      });
      expect(await run(["a", "c"])).toEqual({ fetches: 1, failed: [], updated: ["a"] });
    },
  );

  it("never gives a team source what only the root may fetch", async () => {
    const vendor = upstream("vendor", skills("one"));
    const sources = sourcesOf(vendor.url, ["b", "d"]);
    const report = await sync(
      places,
      host(() => plan(sources)),
    );
    expect(failed(report)).toEqual(["b", "d"]);
    expect(report.skills.names).toEqual(["a", "c"]);
  });
});

it("keeps a changed source's record and due hook when the sync stops before its end", async () => {
  const { file, engine } = threeSources();
  expect((await sync(places, engine)).ok).toBe(true);
  const before = loadState(places);
  write(file("two"), skillMd("two", "after"));
  const stopped: SyncHost = {
    ...engine,
    formerTargets: () => {
      throw new Error("stopped");
    },
  };
  await expect(sync(places, stopped)).rejects.toThrow("stopped");
  const saved = loadState(places);
  expect(saved.sources.two?.skills).not.toEqual(before.sources.two?.skills);
  expect(saved.hooksDue).toEqual(["two:skills/two/SKILL.md"]);
  expect(Object.keys(saved.skillChanges ?? {})).toEqual(["two"]);

  const next = await sync(places, engine);
  expect(next.hooks).toMatchObject([{ name: "changed", matched: ["two:skills/two/SKILL.md"] }]);
  expect(loadState(places)).not.toHaveProperty("hooksDue");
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

describe("a git source's downloads", () => {
  const FILES = {
    "README.md": "readme\n",
    "commands/go.md": "go\n",
    "packages/ui/skills/ui/SKILL.md": skillMd("ui"),
    "skills/note/SKILL.md": skillMd("note"),
    "src/index.ts": "code\n",
  };
  const commands = { commands: { fake: "commands/*" } };
  const at = (id: string, url: string, skills?: string, files?: GitSource["files"]): GitSource => ({
    ...vendored(id, url),
    ...(skills ? { skills } : {}),
    ...(files ? { files } : {}),
  });

  /** A remote that can leave files out, and a sync that counts the requests git makes. */
  function remote(files: Record<string, string> = FILES) {
    const team = upstream("team", files);
    git(team.url, "config", "uploadpack.allowFilter", "true");
    let runs = 0;
    const run = async (sources: Source[], options?: Parameters<typeof sync>[2]) => {
      const trace = join(root, `requests-${runs++}`);
      write(trace, "");
      vi.stubEnv("GIT_TRACE2_EVENT", trace);
      const report = await sync(
        places,
        host(() => plan(sources)),
        options,
      );
      vi.stubEnv("GIT_TRACE2_EVENT", undefined);
      const requests = readFileSync(trace, "utf8")
        .split("\n")
        .filter((line) => line.includes('"event":"start"') && /"fetch"/.test(line)).length;
      return { requests, report };
    };
    return { ...team, run };
  }

  /** The files of the one checkout the cache holds. */
  function checkedOut() {
    const cache = join(places.state, "cache", "git");
    const trees = readdirSync(cache).filter((name) => /^[0-9a-f]{16}$/.test(name));
    expect(trees).toHaveLength(1);
    return readdirSync(join(cache, trees[0]!), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
  }

  it("holds only the skills of a repository, for every source of it", async () => {
    const { url, run } = remote();
    const first = await run([at("one", url, "skills/*")]);
    expect(first).toMatchObject({ requests: 2, report: { ok: true, warnings: [] } });
    expect(checkedOut()).toEqual(["SKILL.md", "SKILL.md"]);

    // Another folder of the same commit is there already.
    const moved = await run([at("one", url, "packages/ui/skills/*")]);
    expect(moved).toMatchObject({ requests: 1, report: { ok: true } });
    expect(moved.report.skills).toMatchObject({ added: ["ui"], removed: ["note"] });

    const both = await run([at("one", url, "skills/*"), at("two", url, "packages/ui/skills/*")]);
    expect(both).toMatchObject({ requests: 1, report: { ok: true } });
    expect(both.report.skills.names).toEqual(["note", "ui"]);
  });

  it("holds every file while a source of the repository provides files", async () => {
    const team = remote();
    const { url, run } = team;
    const skills = at("one", url, "skills/*");
    await run([skills]);
    const added = await run([skills, at("two", url, "packages/ui/skills/*", commands)]);
    expect(added.report.errors).toEqual([]);
    expect(added.report.sources[1]!.changed).toContain("commands/go.md");
    expect(checkedOut()).toContain("index.ts");

    // The run that drops the files still reads the repository as it was recorded.
    const dropped = await run([skills, at("two", url, "packages/ui/skills/*")]);
    expect(dropped.report.errors).toEqual([]);
    team.commit({ "src/index.ts": "changed\n" });
    expect(await run([skills])).toMatchObject({ requests: 1, report: { ok: true, errors: [] } });
    expect(checkedOut()).toEqual(["SKILL.md", "SKILL.md"]);
  });

  it("previews and works offline without the files it left out", async () => {
    const team = remote();
    const { url, run } = team;
    const source = at("one", url, "skills/*");
    await run([source]);
    team.commit({ "skills/note/SKILL.md": skillMd("note", "two") });
    const preview = await run([source], { dryRun: true });
    expect(preview.report).toMatchObject({ ok: true, skills: { updated: ["note"] } });
    const offline = await run([at("one", url, "skills/*", commands)], { offline: true });
    expect(offline).toMatchObject({ requests: 0, report: { ok: true, errors: [] } });
    expect(await run([source])).toMatchObject({
      report: { ok: true, skills: { updated: ["note"] } },
    });
  });

  it("removes the skills when the repository keeps their folder and drops them", async () => {
    const { url, run } = remote();
    const work = join(root, "upstream", "team");
    await run([at("one", url, "skills/*")]);
    git(work, "rm", "--quiet", "skills/note/SKILL.md");
    write(join(work, "skills/README.md"), "none left\n");
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", "drop");
    git(work, "push", "--quiet", "origin", "main");
    const { report } = await run([at("one", url, "skills/*")]);
    expect(report.errors).toEqual([]);
    expect(report.skills.removed).toEqual(["note"]);
  });

  it("compares a fork with the source's own download", async () => {
    const team = remote();
    team.commit({ "skills/note/readme": "kept", "src/other.ts": "other" });
    const base = team.head();
    const personal = join(root, "personal");
    write(join(personal, "skills/note/SKILL.md"), skillMd("note", "mine"));
    team.commit({ "skills/note/SKILL.md": skillMd("note", "two") });
    const sources = [
      local("personal", personal, true),
      at("one", team.url, "packages/ui/skills/*"),
    ];
    const engine = host(() =>
      plan(sources, {
        forks: { note: { from: team.url, path: "skills/note", base, upstream: "git" } },
      }),
    );
    const report = await sync(places, engine);
    expect(report.errors).toEqual([]);
    expect(report.pending.map((entry) => entry.skill)).toEqual(["note"]);
    expect(checkedOut()).toEqual(["SKILL.md", "SKILL.md", "readme"]);
    const work = join(root, "upstream", "team");
    git(work, "rm", "--quiet", "skills/note/SKILL.md");
    team.commit({ "README.md": "changed" });
    const removed = await sync(places, engine);
    expect(removed.pending).toMatchObject([{ skill: "note", files: ["SKILL.md"] }]);
  });
});

describe("a fork's downloads", () => {
  const FILES = {
    "README.md": "readme\n",
    "docs/guide.md": "guide\n",
    "skills/note/SKILL.md": skillMd("note"),
    "skills/note/more.md": "more\n",
    "skills/other/SKILL.md": skillMd("other"),
    "src/index.ts": "code\n",
    "src/one.ts": "one\n",
  };
  const NOTE = ["skills/note/SKILL.md", "skills/note/more.md", "skills/other/SKILL.md"];

  /** Forks of a remote that can leave files out, made at its first commit, and what reads them. */
  function forked(names = ["note"], from?: string) {
    const team = upstream("team", FILES);
    git(team.url, "config", "uploadpack.allowFilter", "true");
    git(team.url, "config", "uploadpack.allowAnySHA1InWant", "true");
    const work = join(root, "upstream", "team");
    const url = from ?? team.url;
    const base = team.head();
    const personal = join(root, "personal");
    for (const name of names) {
      write(join(personal, "skills", name, "SKILL.md"), skillMd(name));
      if (name === "note") write(join(personal, "skills/note/more.md"), "more\n");
    }
    const forks = Object.fromEntries(
      names.map((name) => [
        name,
        { from: url, path: `skills/${name}`, base, upstream: "git" as const },
      ]),
    );
    const current = () => plan([local("personal", personal, true)], { forks });
    let runs = 0;
    /** What `read` returns, and how many times git asked the remote for something meanwhile. */
    const count = async <T>(read: () => Promise<T>) => {
      const trace = join(root, `fork-requests-${runs++}`);
      write(trace, "");
      vi.stubEnv("GIT_TRACE2_EVENT", trace);
      const result = await read().finally(() => vi.stubEnv("GIT_TRACE2_EVENT", undefined));
      const requests = readFileSync(trace, "utf8")
        .split("\n")
        .filter((line) => line.includes('"event":"start"') && line.includes('"fetch"')).length;
      return { requests, result };
    };
    const run = async (options?: Parameters<typeof sync>[2]) => {
      const { requests, result } = await count(() => sync(places, host(current), options));
      return {
        requests,
        changed: Object.fromEntries(result.pending.map(({ skill, files }) => [skill, files])),
        warnings: result.warnings.filter((warning) => warning.includes("changed upstream")),
      };
    };
    /** The files of the checkout of `ref` that comparing forks keeps. */
    const held = (ref?: string) => {
      const dir = join(places.state, "cache", "forks", cloneKey(url, ref));
      return readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => relative(dir, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
        .sort();
    };
    const commit = (changes: Record<string, string>) => team.commit(changes);
    return { url: team.url, commit, work, base, personal, current, count, run, held };
  }

  it("brings only the repository's skills to compare and merge it", async () => {
    const { base, commit, count, current, held, personal, run } = forked();
    commit({ "skills/note/more.md": "changed\n", "src/one.ts": "changed\n" });
    // The upstream commit and the base, each with its files in a second request.
    expect(await run()).toEqual({ requests: 4, changed: { note: ["more.md"] }, warnings: [] });
    expect(held()).toEqual(NOTE);
    expect(held(base)).toEqual(NOTE);
    expect(await run()).toMatchObject({ requests: 1, changed: {} });

    const diff = await count(() => diffSkill(places, current(), "note"));
    expect(diff.requests).toBe(1);
    expect(diff.result).toContain("-changed");
    const merged = await count(() =>
      mergeSkill(places, current(), "note", { editForks: recorder().editForks }),
    );
    expect(merged).toMatchObject({ requests: 1, result: { merged: ["more.md"], conflicts: [] } });
    expect(readFileSync(join(personal, "skills/note/more.md"), "utf8")).toBe("changed\n");
  });

  it("brings every file when its folder is left without a SKILL.md, whichever fork comes first", async () => {
    const { base, commit, held, run, work } = forked(["other", "note"]);
    git(work, "rm", "--quiet", "skills/note/SKILL.md");
    commit({ "skills/other/SKILL.md": skillMd("other", "two") });
    expect(await run()).toMatchObject({
      changed: { note: ["SKILL.md"], other: ["SKILL.md"] },
      warnings: [],
    });
    expect(held()).toEqual(Object.keys(FILES).filter((file) => file !== "skills/note/SKILL.md"));
    expect(held(base)).toEqual(NOTE);
  });

  it("keeps unchanged fork files when a directory replaces the manifest", async () => {
    const { commit, current, personal, work } = forked();
    git(work, "rm", "--quiet", "skills/note/SKILL.md");
    commit({ "skills/note/SKILL.md/guide.md": "guide\n" });
    await sync(places, host(current), { offline: true });

    await mergeSkill(places, current(), "note", { editForks: recorder().editForks });
    expect(readFileSync(join(personal, "skills/note/more.md"), "utf8")).toBe("more\n");
    expect(readFileSync(join(personal, "skills/note/SKILL.md/guide.md"), "utf8")).toBe("guide\n");
  });

  it("asks for nothing more when its folder is gone, and does not take a file for one", async () => {
    const { commit, held, run, work } = forked();
    git(work, "rm", "--quiet", "-r", "skills/note");
    commit({ "README.md": "changed\n" });
    expect(await run()).toMatchObject({
      requests: 4,
      changed: { note: ["SKILL.md", "more.md"] },
      warnings: [],
    });
    expect(held()).toEqual(["skills/other/SKILL.md"]);
    commit({ "README.md": "again\n" });
    expect(await run()).toMatchObject({ requests: 1, changed: {}, warnings: [] });

    commit({ "skills/note": "a file\n" });
    expect(await run()).toMatchObject({
      changed: {},
      warnings: [expect.stringContaining("whether note changed upstream")],
    });
  });

  it("checks the full tree for a file replacing the fork under a different case", async () => {
    const { commit, held, run, work } = forked();
    git(work, "rm", "--quiet", "-r", "skills/note");
    commit({ "skills/Note": "a file\n" });
    await run();
    expect(held()).toContain("skills/Note");
  });

  it.skipIf(process.platform === "win32")(
    "refuses a file behind a linked parent without deleting the fork",
    async () => {
      const { commit, current, personal, work } = forked();
      await sync(places, host(current), { offline: true });
      git(work, "rm", "--quiet", "-r", "skills");
      symlinkSync("archive", join(work, "skills"));
      commit({ "archive/note": "a file\n", "archive/other/SKILL.md": skillMd("other") });

      await expect(
        mergeSkill(places, current(), "note", { editForks: recorder().editForks }),
      ).rejects.toThrow();
      expect(readFileSync(join(personal, "skills/note/more.md"), "utf8")).toBe("more\n");
    },
  );

  // Windows needs a permission to make links, and the transport is a shell script.
  it.skipIf(process.platform === "win32")(
    "follows a link in its folder, and refuses one that leads out of the repository",
    async () => {
      const { commit, count, current, held, run, work } = forked();
      symlinkSync("../../docs/guide.md", join(work, "skills/note/guide.md"));
      commit({});
      expect(await run()).toMatchObject({ changed: { note: ["guide.md"] }, warnings: [] });
      expect(held()).toEqual([...Object.keys(FILES), "skills/note/guide.md"].sort());

      git(work, "rm", "--quiet", "-r", "skills/note");
      symlinkSync(join(root, "personal/skills/note"), join(work, "skills/note"));
      commit({});
      const { result } = await count(() =>
        diffSkill(places, current(), "note").catch((error: Error) => error.message),
      );
      expect(result).toContain("leads out of");
    },
  );

  it.skipIf(process.platform === "win32")(
    "leaves the fork as it was when the connection drops between two requests",
    async () => {
      const { commit, current, personal, url } = forked(["note"], "ssh://git@example.test/team");
      commit({ "skills/note/more.md": "changed\n" });
      const calls = join(root, "calls");
      const transport = join(root, "transport");
      writeFileSync(
        transport,
        `#!/bin/sh
echo call >> '${calls}'
if [ "$(wc -l < '${calls}')" -eq "$FAIL_AT" ]; then exit 1; fi
exec git-upload-pack '${url}'
`,
        { mode: 0o755 },
      );
      vi.stubEnv("GIT_SSH_COMMAND", transport);
      vi.stubEnv("GIT_SSH_VARIANT", "simple");
      await sync(places, host(current), { offline: true });
      const { calls: edits, editForks } = recorder();
      const merge = () => mergeSkill(places, current(), "note", { editForks });
      const text = () => readFileSync(join(personal, "skills/note/more.md"), "utf8");
      // The files of the upstream commit, then those of the base.
      for (const call of ["2", "4"]) {
        write(calls, "");
        vi.stubEnv("FAIL_AT", call);
        await expect(merge()).rejects.toThrow("Could not read from remote");
        expect(text()).toBe("more\n");
      }
      expect(edits).not.toContain("save");
      vi.stubEnv("FAIL_AT", "0");
      expect(await merge()).toMatchObject({ merged: ["more.md"], conflicts: [] });
      expect(text()).toBe("changed\n");
    },
  );
});

describe("a sync while an update is held", () => {
  const script = "#!/bin/sh\necho held\n";
  const store = (copy: "live" | "upstream", file: string) =>
    join(places.state, "store", "team", copy, file);
  const pending = () => loadState(places).sources.team!.pending;

  /**
   * A source of three skills whose `held` skill has an update waiting. Optionally, `loops` links to a folder it
   * already holds, which every staging warns about.
   */
  async function heldUpdate(update: "auto" | "review", linked = false) {
    const team = upstream("team", {
      "skills/held/SKILL.md": skillMd("held", "one"),
      "skills/loops/SKILL.md": skillMd("loops", "one"),
      "skills/loops/docs/note.md": "note\n",
      "skills/plain/SKILL.md": skillMd("plain", "one"),
    });
    const work = join(root, "upstream", "team");
    if (linked) {
      symlinkSync("docs", join(work, "skills", "loops", "again"), "dir");
      team.commit({});
    }
    const source: GitSource = { ...vendored("team", team.url), update };
    const engine = host(() => plan([source]));
    expect((await sync(places, engine)).ok).toBe(true);
    if (update === "auto") write(store("live", "held/SKILL.md"), skillMd("held", "mine"));
    write(join(work, "skills", "held", "run.sh"), script);
    chmodSync(join(work, "skills", "held", "run.sh"), 0o755);
    team.commit({ "skills/held/SKILL.md": skillMd("held", "two") });
    const first = await sync(places, engine);
    expect(first.pending).toHaveLength(1);
    return { team, source, engine, first };
  }

  it("stages the held skill alone and reports the same", async () => {
    const { engine, first } = await heldUpdate("auto");
    const since = pending().held!.since;
    const before = copiedFiles();
    const again = await sync(places, engine);
    expect(copiedFiles() - before).toBe(2); // held/SKILL.md and held/run.sh
    expect(again.pending).toEqual(first.pending);
    expect(again.edited).toEqual(first.edited);
    expect(again.skills.names).toEqual(["held", "loops", "plain"]);
    expect(again.skills).toMatchObject({ added: [], updated: [], removed: [] });
    expect(pending().held!.since).toBe(since);
    expect(readFileSync(store("live", "held/SKILL.md"), "utf8")).toBe(skillMd("held", "mine"));
  });

  // Git on Windows can check out a symlink as a regular file.
  it.skipIf(process.platform === "win32")(
    "still measures settled skills with folder links",
    async () => {
      const { source, engine, first } = await heldUpdate("auto", true);
      const before = copiedFiles();
      const again = await sync(places, engine);
      // Two held files plus two copied while resolving the folder link.
      expect(copiedFiles() - before).toBe(4);
      const warnings = again.sources.find(({ id }) => id === source.id)!.warnings;
      expect(warnings.join("\n")).toContain("loops: left out 1 link");
      expect(warnings).toEqual(first.sources.find(({ id }) => id === source.id)!.warnings);
    },
  );

  it("repairs a damaged held copy, its execute bit included", async () => {
    const { engine } = await heldUpdate("auto");
    const held = store("upstream", "held/run.sh");
    write(held, "damaged\n");
    expect((await sync(places, engine)).ok).toBe(true);
    expect(readFileSync(held, "utf8")).toBe(script);
    if (process.platform !== "win32") {
      chmodSync(held, 0o644);
      expect((await sync(places, engine)).ok).toBe(true);
      expect(fs.statSync(held).mode & 0o111).not.toBe(0);
    }
    rmSync(store("upstream", "held"), { recursive: true });
    expect((await sync(places, engine)).ok).toBe(true);
    expect(readFileSync(held, "utf8")).toBe(script);
  });

  it("installs the update once the edit is undone", async () => {
    const { engine } = await heldUpdate("auto");
    write(store("live", "held/SKILL.md"), skillMd("held", "one"));
    const report = await sync(places, engine);
    expect(report.skills.updated).toEqual(["held"]);
    expect(pending()).toEqual({});
    expect(readFileSync(store("live", "held/SKILL.md"), "utf8")).toBe(skillMd("held", "two"));
  });

  it("applies an approved update", async () => {
    const { engine } = await heldUpdate("review");
    expect((await sync(places, engine)).sources[0]!.status).toBe("review");
    const report = await sync(places, engine, { apply: "team" });
    expect(report.skills.updated).toEqual(["held"]);
    expect(report.skills.names).toEqual(["held", "loops", "plain"]);
    expect(pending()).toEqual({});
    expect(readFileSync(store("live", "held/run.sh"), "utf8")).toBe(script);
  });

  it("keeps everything when the source cannot be reached, then takes a newer commit", async () => {
    const { team, engine, first } = await heldUpdate("auto");
    const waiting = pending();
    renameSync(team.url, `${team.url}.away`);
    const lost = await sync(places, engine);
    expect(lost.sources[0]!.status).toBe("error");
    expect(lost.pending).toEqual(first.pending);
    expect(pending()).toEqual(waiting);
    expect(lost.skills.names).toEqual(["held", "loops", "plain"]);

    renameSync(`${team.url}.away`, team.url);
    team.commit({
      "skills/held/SKILL.md": skillMd("held", "three"),
      "skills/plain/SKILL.md": skillMd("plain", "three"),
    });
    const report = await sync(places, engine);
    expect(report.skills.updated).toEqual(["plain"]);
    expect(readFileSync(store("live", "plain/SKILL.md"), "utf8")).toBe(skillMd("plain", "three"));
    expect(readFileSync(store("upstream", "held/SKILL.md"), "utf8")).toBe(skillMd("held", "three"));
    expect(readFileSync(store("live", "held/SKILL.md"), "utf8")).toBe(skillMd("held", "mine"));
    expect(pending().held!.commit).toBe(team.head());
  });

  it("follows a source whose skill list changes at the same commit", async () => {
    const { source, engine } = await heldUpdate("auto");
    source.exclude = ["plain"];
    expect((await sync(places, engine)).skills).toMatchObject({
      names: ["held", "loops"],
      removed: ["plain"],
    });
    delete source.exclude;
    expect((await sync(places, engine)).skills).toMatchObject({
      names: ["held", "loops", "plain"],
      added: ["plain"],
    });
    expect(Object.keys(pending())).toEqual(["held"]);
  });
});

describe("what counts as a change of a local skill", () => {
  const folder = () => join(root, "mine");
  const inSkill = (file: string) => join(folder(), "skills/note", file);
  const ran = () => join(root, "hook-ran");
  const engine = () =>
    host(() =>
      plan([local("mine", folder())], {
        hooks: [
          {
            name: "watch",
            on: ["mine:**"],
            run: `node -e "require('node:fs').writeFileSync(process.argv[1], '')" "${ran()}"`,
          },
        ],
      }),
    );

  beforeEach(() => {
    write(inSkill("SKILL.md"), skillMd("note"));
    write(inSkill("node_modules/dep/index.js"), "one\n");
    write(inSkill("scripts/node_modules/dep/index.js"), "one\n");
    write(inSkill(".git/HEAD"), "ref: refs/heads/main\n");
  });

  it("leaves node_modules and .git unread, unrecorded and unreported", async () => {
    await sync(places, engine());
    expect(Object.keys(loadState(places).sources.mine!.skills.note!.hashes)).toEqual(["SKILL.md"]);
    rmSync(ran());

    write(inSkill("node_modules/dep/index.js"), "two\n");
    write(inSkill("scripts/node_modules/other/index.js"), "new\n");
    write(inSkill(".git/HEAD"), "ref: refs/heads/other\n");
    const read: string[] = [];
    const readDir = fs.readdirSync;
    fs.readdirSync = new Proxy(readDir, {
      apply(target, receiver, args) {
        read.push(String(args[0]));
        return Reflect.apply(target, receiver, args);
      },
    });
    const readFile = fs.readFileSync;
    fs.readFileSync = ((...args: Parameters<typeof readFile>) => {
      read.push(String(args[0]));
      return readFile(...args);
    }) as typeof readFile;
    syncBuiltinESMExports();
    let report: Report;
    try {
      report = await sync(places, engine());
    } finally {
      fs.readdirSync = readDir;
      fs.readFileSync = readFile;
      syncBuiltinESMExports();
    }
    expect(read).toContain(inSkill("SKILL.md"));
    expect(read.filter((file) => /[\\/](?:node_modules|\.git)(?:[\\/]|$)/.test(file))).toEqual([]);
    expect(report.sources[0]).toMatchObject({ status: "unchanged", changed: [] });
    expect(existsSync(ran())).toBe(false);
  });

  it("reports a change in a folder whose name only resembles them", async () => {
    const files = [".github/ci.yml", "my.git/HEAD", "node_modules-notes/a.md"];
    for (const file of files) write(inSkill(file), "one\n");
    await sync(places, engine());
    rmSync(ran());
    for (const file of files) write(inSkill(file), "two\n");
    const report = await sync(places, engine());
    expect(report.sources[0]).toMatchObject({
      status: "updated",
      changed: files.map((file) => `skills/note/${file}`),
    });
    expect(existsSync(ran())).toBe(true);
  });

  it("reports no change after an empty commit in a skill that is a repository", async () => {
    rmSync(folder(), { recursive: true });
    write(join(folder(), "SKILL.md"), skillMd("note"));
    git(folder(), "init", "--quiet");
    git(folder(), "add", "-A");
    git(folder(), "commit", "--quiet", "-m", "init");
    const { skills: _, ...source } = local("mine", folder());
    const rooted = host(() => plan([source]));
    await sync(places, rooted);
    git(folder(), "commit", "--quiet", "--allow-empty", "-m", "nothing");
    const report = await sync(places, rooted);
    expect(report.sources[0]).toMatchObject({ status: "unchanged", changed: [] });
    expect(report.skills.names).toEqual(["note"]);
  });

  it("still copies installed dependencies, and their changes, in copy mode", async () => {
    const copied = join(target, "note/node_modules/dep/index.js");
    await sync(places, engine(), { copy: true });
    expect(readFileSync(copied, "utf8")).toBe("one\n");
    write(inSkill("node_modules/dep/index.js"), "two\n");
    const report = await sync(places, engine(), { copy: true });
    expect(report.sources[0]!.status).toBe("unchanged");
    expect(readFileSync(copied, "utf8")).toBe("two\n");
  });
});

// The transports are shell scripts.
describe.skipIf(process.platform === "win32")("several working clones", () => {
  const file = (name: string) => `skills/${name}/SKILL.md`;
  let log: string;
  let engine: SyncHost;
  let sources: Source[];

  /** A repository reached over `transport`, and its working clone at `path`. */
  function repository(name: string, path = join(root, "work", name)) {
    const remote = upstream(name, { [file(name)]: skillMd(name, "one") });
    const source: Source = {
      kind: "clone",
      id: name,
      git: `ssh://git@example.test${remote.url}`,
      path,
      adopt: false,
      followLinks: false,
      update: "auto",
      origin: planFile,
    };
    sources.push(source);
    return { ...remote, source, path };
  }

  /** Runs `body` with `$running`, how many transports run now, and logs that number. */
  function transport(body = "") {
    const script = join(root, "transport");
    writeFileSync(
      script,
      `#!/bin/sh
mkdir -p '${root}/running'
: > '${root}/running/'$$
trap 'rm -f "${root}/running/"$$' EXIT
running=$(ls '${root}/running' | wc -l | tr -d ' ')
echo $running >> '${log}'
${body}
sleep 0.3
sh -c "$2"
`,
      { mode: 0o755 },
    );
    vi.stubEnv("GIT_SSH_COMMAND", script);
    vi.stubEnv("GIT_SSH_VARIANT", "simple");
  }

  const run = async (options?: Parameters<typeof sync>[2]) => {
    write(log, "");
    const report = await sync(places, engine, options);
    const running = readFileSync(log, "utf8").split("\n").filter(Boolean).map(Number);
    return { report, fetches: running.length, most: Math.max(0, ...running) };
  };

  beforeEach(() => {
    log = join(root, "log");
    sources = [];
    engine = host(() => plan(sources));
    transport();
  });

  it("clones and fetches four at a time, and reports them in source order", async () => {
    const names = ["a", "b", "c", "d", "e", "f"];
    const remotes = names.map((name) => repository(name));
    const cold = await run();
    expect(cold).toMatchObject({ fetches: 6, most: 4 });
    expect(cold.report.errors).toEqual([]);
    expect(cold.report.sources).toMatchObject(names.map((id) => ({ id, status: "installed" })));
    expect(readdirSync(join(root, "work")).sort()).toEqual(names);

    remotes[4]!.commit({ [file("e")]: skillMd("e", "two") });
    const warm = await run();
    expect(warm).toMatchObject({ fetches: 6, most: 4 });
    expect(warm.report.sources).toMatchObject(
      names.map((id) => ({ id, status: id === "e" ? "updated" : "unchanged" })),
    );
    expect(git(remotes[4]!.path, "rev-parse", "HEAD")).toBe(remotes[4]!.head());
  });

  it("fetches from a local working clone after it fast-forwards", async () => {
    const a = repository("a");
    const path = join(root, "work", "b");
    sources.push({ ...a.source, id: "b", path, git: a.path });
    expect((await run()).report.errors).toEqual([]);
    a.commit({ [file("a")]: skillMd("a", "two") });
    expect((await run()).report.errors).toEqual([]);
    expect(git(path, "rev-parse", "HEAD")).toBe(a.head());
  });

  it("never runs two at once in one folder, nested folders or worktrees", async () => {
    const main = repository("main");
    repository("nested", join(main.path, "vendor", "nested"));
    sources.push({ ...main.source, id: "same" });
    expect((await run()).most).toBe(1);

    const tree = join(root, "tree");
    git(main.path, "worktree", "add", "--quiet", "--track", "-b", "side", tree, "origin/main");
    sources.push({ ...main.source, id: "tree", path: tree });
    const warm = await run();
    expect(warm.report.errors).toEqual([]);
    expect(warm).toMatchObject({ fetches: 4, most: 1 });
  });

  it.each(["clone", "git", "vendored first"])(
    "isolates retries when downloads overlap (%s)",
    async (kind) => {
      for (const name of ["a", "b"]) {
        if (kind === (name === "a" ? "vendored first" : "git")) {
          const remote = upstream(name, { [file(name)]: skillMd(name, "one") });
          sources.push(vendored(name, `ssh://git@example.test${remote.url}`));
        } else repository(name);
      }
      transport(`case "$2" in
      *'/b.git'*) touch '${root}/started'; sleep 1;;
      *'/a.git'*)
        while [ ! -f '${root}/started' ]; do sleep 0.01; done
        [ "$(ls '${root}/running' | wc -l)" -gt 1 ] && exit 1;;
    esac`);
      const { report, fetches } = await run();
      expect(report.errors).toEqual([]);
      expect(fetches).toBe(3);
    },
  );

  it("downloads shared clones alone alongside independent sources", async () => {
    const shared = repository("a");
    sources.push({ ...shared.source, id: "same" });
    repository("b");
    const result = await run();
    expect(result.report.errors).toEqual([]);
    expect(result.most).toBe(1);
  });

  it("tries again alone what failed while others ran, and keeps failures apart", async () => {
    const names = ["a", "b", "c", "d"];
    const remotes = names.map((name) => repository(name));
    // As an SSH server that refuses connections over its limit.
    transport(`[ $running -gt 1 ] && exit 1`);
    const refused = await run();
    expect(refused.report.errors).toEqual([]);
    expect(refused.fetches).toBeGreaterThan(4);

    transport(`case "$2" in *'/b.git'*) echo 'no access' >&2; exit 1;; esac`);
    for (const [i, remote] of remotes.entries())
      remote.commit({ [file(names[i]!)]: skillMd(names[i]!, "two") });
    const { report } = await run();
    expect(report.sources.map(({ status }) => status)).toEqual([
      "updated",
      "error",
      "updated",
      "updated",
    ]);
    expect(report.errors).toEqual([expect.stringContaining("no access")]);
    expect(report.skills.names).toEqual(names);
  });

  it("names the clone's own folder in the error of a first clone", async () => {
    const { source, path } = repository("a", join(root, "work", "$&"));
    transport("exit 1");
    const { report } = await run();
    expect(report.errors).toEqual([expect.stringContaining(`${source.git} ${path} failed`)]);
    expect(readdirSync(dirname(path))).toEqual([]);
  });

  it("downloads nothing for a folder that is in the way", async () => {
    const { path } = repository("a");
    write(join(path, "notes.md"), "mine");
    const { report, fetches } = await run();
    expect(report.errors).toEqual([expect.stringContaining("exists and is not a git repository")]);
    expect(fetches).toBe(0);
  });

  it("stops every clone with the sync and leaves unrelated siblings alone", async () => {
    const names = ["a", "b", "c", "d", "e"];
    for (const name of names) repository(name);
    transport(`echo $$ >> '${root}/pids'; exec sleep 50`);
    vi.stubEnv("TOOLKIT_SYNC_TIMEOUT_MS", "2500");
    await expect(run()).rejects.toThrow("while fetching a");
    vi.stubEnv("TOOLKIT_SYNC_TIMEOUT_MS", undefined);
    const pids = readFileSync(join(root, "pids"), "utf8").trim().split("\n").map(Number);
    expect(pids).toHaveLength(4);
    const alive = () =>
      pids.filter((pid) => spawnSync("ps", ["-o", "stat=", "-p", `${pid}`]).stdout.length > 0);
    await vi.waitFor(() => expect(alive()).toEqual([]));
    expect(readdirSync(join(root, "work"))).toEqual([]);

    const sibling = `.a.${PROGRAM}-clone`;
    const notes = join(root, "work", sibling, "notes.md");
    write(notes, "mine");
    rmSync(join(root, "running"), { recursive: true });
    transport();
    const { report } = await run();
    expect(report.sources).toMatchObject(names.map((id) => ({ id, status: "installed" })));
    expect(readdirSync(join(root, "work")).sort()).toEqual([sibling, ...names]);
    await run();
    expect(readFileSync(notes, "utf8")).toBe("mine");
  });

  it("clones and fetches nothing in a dry run or offline", async () => {
    const existing = repository("a");
    await run();
    existing.commit({ [file("a")]: skillMd("a", "two") });
    const tracked = git(existing.path, "rev-parse", "origin/main");
    repository("b");
    await run({ dryRun: true });
    expect((await run({ offline: true })).fetches).toBe(0);
    expect(git(existing.path, "rev-parse", "origin/main")).toBe(tracked);
    expect(readdirSync(join(root, "work"))).toEqual(["a"]);
  });
});
