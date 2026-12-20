import { symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { linkTarget, linkTargetDir, readTargetManifest } from "../src/io/linker.ts";
import { places, scratch } from "./places.ts";

it("leaves a hand-made link at the new spelling when the recorded link is gone", () => {
  const dir = join(scratch(), "agent");
  const target = scratch();
  const other = scratch();
  const link = { name: "alpha", target, source: "test" };
  linkTargetDir(places(), dir, [link]);
  unlinkSync(join(dir, "alpha"));
  const path = join(dir, "Alpha");
  symlinkSync(other, path, process.platform === "win32" ? "junction" : "dir");

  for (const dryRun of [true, false]) {
    const report = linkTargetDir(places(), dir, [{ ...link, name: "Alpha" }], { dryRun });
    expect(report.foreign).toEqual(["Alpha"]);
    expect(report.replaced).toEqual([]);
    expect(linkTarget(path)).toBe(other);
  }
  expect(Object.keys(readTargetManifest(places(), dir).links)).toEqual([]);
});

it("carries case and Unicode renames past unrelated additions and exact matches", () => {
  const dir = join(scratch(), "agent");
  const target = scratch();
  const links = (names: string[]) => names.map((name) => ({ name, target, source: "test" }));
  linkTargetDir(places(), dir, links(["alpha", "café", "keep", "remove"]));
  const names = ["new", "Alpha", "cafe\u0301", "keep"];
  const preview = linkTargetDir(places(), dir, links(names), { dryRun: true });
  const report = linkTargetDir(places(), dir, links(names));
  expect(preview).toEqual(report);
  expect(report.created).toEqual(["new"]);
  expect(report.removed).toEqual(["remove"]);
  expect(report.errors).toEqual([]);
  expect(Object.keys(readTargetManifest(places(), dir).links).sort()).toEqual(names.sort());
});
