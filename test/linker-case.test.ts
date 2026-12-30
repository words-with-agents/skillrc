// MAC10: on a disk that ignores case (macOS, Windows), the skill "Mine" lands on the folder "mine",
// and a warning about that folder names it as the disk lists it. This file's disk folds case when
// the linker looks a name up, so the test runs the same on a case-sensitive disk.
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vite-plus/test";
import { writeJson } from "../src/io/fs.ts";
import { linkTargetDir, readTargetManifest, recordFile } from "../src/io/linker.ts";
import { places, scratch } from "./places.ts";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const { basename, dirname, join } = await import("node:path");
  const listed = (path: string) => {
    const name = basename(path).normalize("NFC").toLowerCase();
    const entry = fs
      .readdirSync(dirname(path))
      .find((entry) => entry.normalize("NFC").toLowerCase() === name);
    return entry === undefined ? path : join(dirname(path), entry);
  };
  return {
    ...fs,
    readlinkSync: (path: string) => fs.readlinkSync(listed(path)),
    unlinkSync: (path: string) => fs.unlinkSync(listed(path)),
  };
});

vi.mock("../src/io/fs.ts", async (importOriginal) => {
  const fs = await importOriginal<typeof import("../src/io/fs.ts")>();
  const { readdirSync } = await import("node:fs");
  const { basename, dirname, join } = await import("node:path");
  const folded = (path: string) => {
    if (!fs.lstat(dirname(path))?.isDirectory()) return undefined;
    const name = basename(path).normalize("NFC").toLowerCase();
    const listed = readdirSync(dirname(path)).find(
      (entry) => entry.normalize("NFC").toLowerCase() === name,
    );
    return listed === undefined ? undefined : fs.lstat(join(dirname(path), listed));
  };
  return { ...fs, lstat: (path: string) => fs.lstat(path) ?? folded(path) };
});

it("MAC10. a warning about a folder names it as the disk lists it", () => {
  const dir = join(scratch(), "agent-folder");
  mkdirSync(join(dir, "mine"), { recursive: true });
  const target = join(scratch(), "Mine");
  mkdirSync(target);
  const report = linkTargetDir(places(), dir, [{ name: "Mine", target, source: "test" }]);
  expect(report.foreign).toEqual(["Mine"]);
  expect(report.warnings).toEqual([
    `${join(dir, "mine")} is a folder fleetrc did not make, so it stays; this disk keeps "mine" and the skill "Mine" in one folder, so Mine is not linked there`,
  ]);
});

it("names a hand-made folder in the Unicode form the disk lists", () => {
  const dir = join(scratch(), "agent-folder");
  const listed = "cafe\u0301";
  mkdirSync(join(dir, listed), { recursive: true });
  const report = linkTargetDir(places(), dir, [
    { name: "café", target: scratch(), source: "test" },
  ]);
  expect(report.foreign).toEqual(["café"]);
  expect(report.warnings[0]).toContain(join(dir, listed));
});

it("MAC10. a warning after a replaced link names it as the disk lists it now", () => {
  const p = places();
  const dir = join(scratch(), "agent-folder");
  const [old, upper, lower] = [scratch(), scratch(), scratch()];
  mkdirSync(join(dir, "hand-made"), { recursive: true });
  symlinkSync(old, join(dir, "mine"), process.platform === "win32" ? "junction" : "dir");
  writeJson(join(dir, recordFile(p)), {
    version: 1,
    links: { Mine: { target: old, kind: "symlink", source: "test" } },
  });
  const report = linkTargetDir(p, dir, [
    { name: "hand-made", target: scratch(), source: "test" },
    { name: "Mine", target: upper, source: "test" },
    { name: "mine", target: lower, source: "test" },
  ]);
  expect(report.errors).toEqual([]);
  expect(report.replaced).toEqual(["Mine"]);
  expect(report.warnings[1]).toBe(
    `${join(dir, "Mine")} links to ${upper}. fleetrc cannot confirm it made this link, so it stays; this disk keeps "Mine" and the skill "mine" in one folder, so mine is not linked there. To install ${lower} here, delete the link and sync again.`,
  );
  expect(Object.keys(readTargetManifest(p, dir).links)).toEqual(["Mine"]);
});
