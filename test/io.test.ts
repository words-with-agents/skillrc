// io functions that fleetrc's end-to-end rounds checked directly: case collisions (MAC3), names Windows can't write (W-NAME), and file hashes of files
// named like Object.prototype keys (CX7). The command checks (H1, H2) moved with exec to fleethosts.
import { lstatSync, mkdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { fileStamp } from "skillrc/io";
import { changedFiles, hashDir } from "../src/io/fs.ts";
import { collisions, refusals } from "../src/io/gitcache.ts";
import { places, scratch } from "./places.ts";

/** Writes `files`, by path under `root`. */
function writeFiles(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

describe("names on disk", () => {
  it("MAC3. collisions keep the first path in byte order, by folder", () => {
    expect(
      collisions([
        "skills/foo/SKILL.md",
        "skills/Foo/SKILL.md",
        "skills/Foo/a.md",
        "skills/foo/b.md",
        "skills/cafe\u0301/SKILL.md",
        "skills/caf\u00e9/SKILL.md",
        "skills/bar./SKILL.md",
        "skills/bar/SKILL.md",
        "README.md",
      ]),
    ).toEqual([
      { path: "skills/bar.", kept: "skills/bar" },
      { path: "skills/caf\u00e9", kept: "skills/cafe\u0301" },
      { path: "skills/foo", kept: "skills/Foo" },
    ]);
  });

  it("W-NAME. refusals name the first part of each path that Windows can't write", () => {
    expect(
      refusals([
        "skills/good/SKILL.md",
        "skills/bad/aux.txt",
        "skills/bad/AUX .md",
        "skills/bad/nul",
        "skills/bad/notes.",
        "skills/bad/notes ",
        "skills/bad/foo:bar",
        "skills/bad/back\\slash",
        "skills/con/SKILL.md",
        "skills/con/notes.md",
        "skills/longna~1/SKILL.md",
        "skills/PROGRA~1.TXT",
        "skills/.GIT/config",
        "skills/console/SKILL.md",
        "skills/auxiliary.md",
        "skills/tilde~1-skill/SKILL.md",
        "skills/longname~1.json5",
      ]).map((refusal) => refusal.path),
    ).toEqual([
      "skills/bad/aux.txt",
      "skills/bad/AUX .md",
      "skills/bad/nul",
      "skills/bad/notes.",
      "skills/bad/notes ",
      "skills/bad/foo:bar",
      "skills/bad/back\\slash",
      "skills/con",
      "skills/longna~1",
      "skills/PROGRA~1.TXT",
      "skills/.GIT",
    ]);
  });

  it("CX7. file hashes keep __proto__ and constructor as files", () => {
    const dir = scratch();
    writeFiles(dir, { ["__proto__"]: "a", constructor: "b", "x/toString": "c" });
    const hashes = hashDir(places(), dir);
    expect(Object.keys(hashes).sort()).toEqual(["__proto__", "constructor", "x/toString"]);
    expect(changedFiles({}, hashes)).toEqual(["__proto__", "constructor", "x/toString"]);
    expect(changedFiles(hashes, {})).toEqual(["__proto__", "constructor", "x/toString"]);
  });
});

describe("fileStamp", () => {
  it("waits for the write to settle even when the modification time was restored", () => {
    const path = join(scratch(), "config.toml");
    expect(fileStamp(path)).toEqual({ stamp: "missing", settled: true });
    writeFileSync(path, "x = 1");
    utimesSync(path, 1, 1);
    const changed = lstatSync(path).ctimeMs;
    const clock = vi.spyOn(Date, "now").mockReturnValue(changed + 10);
    try {
      const fresh = fileStamp(path);
      expect(fresh.settled).toBe(false);
      expect(fileStamp(path, { racyMs: 5 }).settled).toBe(true);
      clock.mockReturnValue(changed + 21);
      expect(fileStamp(path)).toEqual({ stamp: fresh.stamp, settled: true });
      clock.mockReturnValue(changed - 30);
      expect(fileStamp(path).settled).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("distinguishes a resize, a timestamp change and a replacement of the same size", () => {
    const path = join(scratch(), "config.toml");
    writeFileSync(path, "x = 1");
    const first = fileStamp(path);
    writeFileSync(path, "x = 12");
    const resized = fileStamp(path);
    expect(resized.stamp).not.toBe(first.stamp);
    utimesSync(path, 1, 1);
    const touched = fileStamp(path);
    expect(touched.stamp).not.toBe(resized.stamp);
    const replacement = path + ".new";
    writeFileSync(replacement, "x = 34");
    utimesSync(replacement, 1, 1);
    renameSync(replacement, path);
    const { dev, ino, mode, size, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true });
    const replaced = fileStamp(path);
    expect(replaced.stamp).toBe([dev, ino, mode, size, mtimeNs, ctimeNs].join(":"));
    expect(replaced.stamp).not.toBe(touched.stamp);
  });
});
