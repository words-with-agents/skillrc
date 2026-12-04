// MAC10: on a disk that ignores case (macOS, Windows), the skill "Mine" lands on the folder "mine",
// and a warning about that folder names it as the disk lists it. This file's disk folds case when
// the linker looks a name up, so the test runs the same on a case-sensitive disk.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vite-plus/test";
import { linkTargetDir } from "../src/io/linker.ts";
import { places, scratch } from "./places.ts";

vi.mock("../src/io/fs.ts", async (importOriginal) => {
  const fs = await importOriginal<typeof import("../src/io/fs.ts")>();
  const { readdirSync } = await import("node:fs");
  const { basename, dirname, join } = await import("node:path");
  const folded = (path: string) => {
    if (!fs.lstat(dirname(path))?.isDirectory()) return undefined;
    const name = basename(path).toLowerCase();
    const listed = readdirSync(dirname(path)).find((entry) => entry.toLowerCase() === name);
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
