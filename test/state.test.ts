// state.json: keys named like Object.prototype members survive a save and load (CX7), and the
// temporary files a write leaves behind go only when no live process may still finish them.
import { spawn } from "node:child_process";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { jsonTemp, tempOwner } from "../src/io/fs.ts";
import { loadState, saveState, type State, sweepJsonTemps } from "../src/sync/index.ts";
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

  it("keeps records whose path has no known base out of the sync, and saves them aside", () => {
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
      }),
    ) as State;
    saveState(at, state);

    const warnings: string[] = [];
    const loaded = loadState(at, { warnings });
    expect(Object.keys(loaded.links ?? {})).toEqual([known]);
    expect(Object.keys(loaded.entries ?? {})).toEqual(["mcp/here"]);
    expect(loaded.unresolvedOwnership).toEqual({
      links: { "profile/AGENTS.md": { ...link, link: "symlink" } },
      entries: { "mcp/docs": entry("profile/config.toml") },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("unresolvedOwnership");

    saveState(at, loaded);
    expect(loadState(at).unresolvedOwnership).toEqual(loaded.unresolvedOwnership);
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
    // Written by an older fleetrc, which named no host.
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
