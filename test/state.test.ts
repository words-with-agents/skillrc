// state.json: keys named like Object.prototype members survive a save and load (CX7), and the
// temporary files a write leaves behind go only when no live process may still finish them.
import { spawn } from "node:child_process";
import { existsSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { jsonTemp, tempOwner } from "../src/io/fs.ts";
import { loadState, saveState, type State, sweepJsonTemps } from "../src/sync/index.ts";
import { StateFile } from "../src/sync/state.ts";
import { places, scratch } from "./places.ts";

describe("state.json", () => {
  it("CX7. state.json keeps skills and sources named like Object.prototype keys", () => {
    // Parsed, as state.json is: an object literal would read __proto__ as its prototype.
    const state = JSON.parse(`{
      "version": 1,
      "sources": {
        "__proto__": {
          "kind": "git",
          "skills": { "__proto__": { "hashes": { "__proto__": "h" } }, "constructor": { "hashes": {} } },
          "pending": {}
        }
      },
      "skills": { "__proto__": { "source": "__proto__", "dir": "/x", "addedAt": "t", "changedAt": "t" } }
    }`) as State;
    saveState(places(), state);
    const loaded = loadState(places());
    expect(Object.keys(loaded.sources)).toEqual(["__proto__"]);
    expect(Object.keys(loaded.sources.__proto__!.skills).sort()).toEqual([
      "__proto__",
      "constructor",
    ]);
    expect(Object.keys(loaded.sources.__proto__!.skills.__proto__!.hashes)).toEqual(["__proto__"]);
    expect(Object.keys(loaded.skills)).toEqual(["__proto__"]);
    expect("toString" in loaded.skills).toBe(false);
    expect("constructor" in loaded.sources).toBe(false);
  });

  it("reads only the records whose path has a known base", () => {
    const at = places();
    const link = {
      source: "s",
      kind: "instructions",
      item: "AGENTS.md",
      agent: "codex",
      target: "t",
    };
    const entry = (file: string) => ({ file, key: "mcpServers.docs", hash: "h" });
    const known = join(scratch(), "AGENTS.md");
    const state = JSON.parse(
      JSON.stringify({
        version: 1,
        sources: {},
        skills: {},
        links: { "profile/AGENTS.md": link, [known]: link },
        entries: { "mcp/docs": entry("profile/config.toml"), "mcp/here": entry(known) },
        otherMcpEntries: {
          "profile/config.toml": { "mcp/docs": entry("profile/config.toml") },
          [known]: { "mcp/here": entry(known), "mcp/docs": entry("profile/config.toml") },
        },
      }),
    ) as State;
    saveState(at, state);

    const loaded = loadState(at);
    expect(Object.keys(loaded.links ?? {})).toEqual([known]);
    expect(Object.keys(loaded.entries ?? {})).toEqual(["mcp/here"]);
    expect(loaded.otherMcpEntries).toEqual({ [known]: { "mcp/here": entry(known) } });
  });

  it("reads an absolute path with a `.` segment as the path it leads to", () => {
    const at = places();
    const dir = scratch();
    const dotted = (file: string) => `${dir}/./${file}`;
    const link = {
      source: "s",
      kind: "instructions",
      item: "AGENTS.md",
      agent: "codex",
      target: "t",
      link: "copy",
      hash: "h",
    };
    const entry = { file: dotted("config.toml"), key: "mcpServers.docs", hash: "h" };
    saveState(at, {
      version: 1,
      sources: {},
      skills: {},
      links: { [dotted("AGENTS.md")]: link },
      entries: { "mcp/codex/docs": entry },
      otherMcpEntries: { [dotted("other.toml")]: { "mcp/codex/docs": entry } },
    } as State);

    const loaded = loadState(at);
    const file = join(dir, "config.toml");
    expect(Object.keys(loaded.links ?? {})).toEqual([join(dir, "AGENTS.md")]);
    expect(loaded.entries?.["mcp/codex/docs"]?.file).toBe(file);
    expect(loaded.otherMcpEntries).toEqual({
      [join(dir, "other.toml")]: { "mcp/codex/docs": { ...entry, file } },
    });
  });

  it("drops a fork record whose tree is not a v2 hash, so the next sync computes it again", () => {
    const at = places();
    const fork = (tree: string) => ({ base: "b", upstream: "u", tree, files: ["SKILL.md"] });
    saveState(at, {
      version: 1,
      sources: {},
      skills: {},
      forks: { old: fork("0123abcd"), current: fork("v2:0123abcd") },
    } as State);
    expect(loadState(at).forks).toEqual({ current: fork("v2:0123abcd") });
  });

  it("keeps an index archive's record, and drops one it cannot read so it is downloaded again", () => {
    const at = places();
    const archive = { digest: "sha256:ab", files: 1, bytes: 2, depth: 1 };
    const broken = { digest: "sha256:ab" };
    saveState(at, {
      version: 1,
      sources: {
        site: {
          kind: "index",
          skills: { good: { hashes: {}, archive }, bad: { hashes: {}, archive: broken } },
          leftOut: { good: archive, bad: broken },
          pending: {},
        },
      },
      skills: {},
    } as unknown as State);
    expect(loadState(at).sources.site).toMatchObject({
      skills: { good: { hashes: {}, archive }, bad: { hashes: {} } },
      leftOut: { good: archive },
    });
    expect(loadState(at).sources.site!.skills.bad!.archive).toBeUndefined();
    expect(loadState(at).sources.site!.leftOut).not.toHaveProperty("bad");
  });

  it("copies a state file it cannot read to the backup folder only when asked to", () => {
    const at = places();
    saveState(at, { version: 1, sources: {}, skills: {} } as State);
    const file = join(at.state, "state.json");
    writeFileSync(file, "{");
    const warnings: string[] = [];
    expect(loadState(at, { warnings }).skills).toEqual({});
    expect(warnings).toEqual([]);
    loadState(at, { warnings, backupInvalid: true });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("kept the old one at");
  });
});

describe("checkpoints of a sync's state", () => {
  function running() {
    const root = scratch();
    const at = { program: "fleetrc", state: join(root, "state"), config: join(root, "config") };
    const source = () => ({ kind: "local" as const, fetchedAt: "before", skills: {}, pending: {} });
    saveState(at, { version: 1, sources: { one: source(), two: source() }, skills: {} });
    return { at, file: new StateFile(at, loadState(at)) };
  }

  it("leaves a new fetch date to the next save", () => {
    const { at, file } = running();
    file.state.sources.one!.fetchedAt = "now";
    file.checkpoint("one");
    expect(loadState(at).sources.one?.fetchedAt).toBe("before");

    file.state.sources.two!.commit = "abc";
    file.checkpoint("two");
    expect(loadState(at).sources).toMatchObject({
      one: { fetchedAt: "now" },
      two: { commit: "abc" },
    });
  });

  it.each<[string, (state: State) => void]>([
    ["an install record", (state) => (state.sources.one!.skills.note = { hashes: { f: "h" } })],
    [
      "a held update",
      (state) => (state.sources.one!.pending.note = { reason: "review", since: "now" }),
    ],
    ["a skill change", (state) => (state.skillChanges = { one: { skills: { note: "now" } } })],
    ["a hook that is due", (state) => (state.hooksDue = ["one:note/SKILL.md"])],
  ])("saves %s", (_what, change) => {
    const { at, file } = running();
    change(file.state);
    const expected = structuredClone(file.state);
    file.checkpoint("one");
    expect(loadState(at)).toEqual(expected);
  });

  it("saves the first fetch of a source that had nothing to install", () => {
    const { at, file } = running();
    delete file.state.sources.one!.fetchedAt;
    file.save();
    file.state.sources.one!.fetchedAt = "now";
    file.checkpoint("one");
    expect(loadState(at).sources.one?.fetchedAt).toBe("now");
  });

  it("saves what changed outside the sources when it names none", () => {
    const { at, file } = running();
    file.state.timerNotice = "daily";
    file.checkpoint();
    expect(loadState(at).timerNotice).toBe("daily");
  });

  it("takes in what another command wrote, even when the source is unchanged", () => {
    const { at, file } = running();
    const other = loadState(at);
    other.sources.two!.commit = "merged";
    saveState(at, other);
    file.state.sources.one!.fetchedAt = "now";
    file.checkpoint("one");
    expect(file.state.sources.two?.commit).toBe("merged");
    expect(loadState(at).sources).toMatchObject({
      one: { fetchedAt: "now" },
      two: { commit: "merged" },
    });
  });

  it("merges in what another command wrote after this run's own save", () => {
    const { at, file } = running();
    file.state.sources.one!.commit = "first";
    file.checkpoint("one");
    const other = loadState(at);
    other.sources.two!.commit = "merged";
    saveState(at, other);
    file.state.sources.one!.commit = "second";
    file.save();
    expect(file.state.sources.two?.commit).toBe("merged");
    expect(loadState(at).sources).toMatchObject({
      one: { commit: "second" },
      two: { commit: "merged" },
    });
  });

  it.each<[string, (path: string) => void]>([
    ["deleted", (path) => rmSync(path)],
    ["broke", (path) => writeFileSync(path, "{")],
  ])("writes the whole state again when something %s the file it saved", (_what, damage) => {
    const { at, file } = running();
    file.state.sources.one!.commit = "first";
    file.save();
    damage(join(at.state, "state.json"));
    file.state.sources.two!.commit = "second";
    file.checkpoint("two");
    expect(loadState(at).sources).toMatchObject({
      one: { commit: "first" },
      two: { commit: "second" },
    });
  });
});

describe("temporary files of state.json on a HOME other machines share", () => {
  it("go when this host wrote them and their process is gone, or when they are over an hour old", async () => {
    const dir = scratch();
    const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((done) => gone.on("exit", done));
    const state = join(dir, "state.json");
    const file = (name: string, hoursOld = 0) => {
      const path = join(dir, name);
      writeFileSync(path, "{");
      const at = new Date(Date.now() - hoursOld * 3_600_000);
      utimesSync(path, at, at);
      return path;
    };
    // Named by `jsonTemp`, as `writeJson` names the file it writes through.
    const named = (path: string, pid: number, owner = tempOwner()) =>
      basename(jsonTemp(path, pid)).replace(`.${tempOwner()}.`, `.${owner}.`);
    const mineDead = file(named(state, gone.pid!));
    const mineRunning = file(named(state, process.ppid));
    // Another machine's write in progress: its pid means nothing here.
    const otherHost = file(named(state, gone.pid!, "laptop"));
    const otherHostOld = file(named(join(dir, "last-run.json"), gone.pid!, "laptop"), 2);
    // A temp file whose name carries no writer: only its age decides.
    const unknown = file(`state.json.${gone.pid}.0123456789ab.tmp`);
    const unknownOld = file(`state.json.${gone.pid}.tmp`, 2);
    const unrelated = file("notes.json.tmp", 2);
    sweepJsonTemps(dir);
    expect(existsSync(mineDead)).toBe(false);
    expect(existsSync(mineRunning)).toBe(true);
    expect(existsSync(otherHost)).toBe(true);
    expect(existsSync(otherHostOld)).toBe(false);
    expect(existsSync(unknown)).toBe(true);
    expect(existsSync(unknownOld)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
  });
});
