import { readFileSync, writeFileSync, linkSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import {
  createLinkTargetCache,
  linkTarget,
  linkTargetDir,
  readTargetManifest,
} from "../src/io/linker.ts";
import { dirSnapshot } from "../src/io/fs.ts";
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

it.runIf(process.platform === "linux")(
  "previews a second name for the same symlink as foreign",
  () => {
    const dir = join(scratch(), "agent");
    const link = { name: "alpha", target: scratch(), source: "test" };
    linkTargetDir(places(), dir, [link]);
    const path = join(dir, "Alpha");
    linkSync(join(dir, "alpha"), path);

    const desired = [{ ...link, name: "Alpha", target: scratch() }];
    const preview = linkTargetDir(places(), dir, desired, { dryRun: true });
    const report = linkTargetDir(places(), dir, desired);
    expect(preview).toEqual(report);
    expect(report.foreign).toEqual(["Alpha"]);
    expect(report.removed).toEqual(["alpha"]);
    expect(linkTarget(path)).toBe(link.target);
  },
);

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

it("preserves edits saved after a copy snapshot when the source changes", () => {
  const p = places();
  const dir = join(scratch(), "agent");
  const target = scratch();
  const links = [{ name: "alpha", target, source: "test" }];
  const source = join(target, "SKILL.md");
  writeFileSync(source, "original");
  linkTargetDir(p, dir, links, { copy: true });
  const path = join(dir, "alpha");
  const cache = createLinkTargetCache(new Map([[path, dirSnapshot(p, path)]]));
  const local = join(path, "SKILL.md");
  writeFileSync(local, "local");
  writeFileSync(source, "upstream");

  for (const dryRun of [false, true]) {
    const report = linkTargetDir(p, dir, links, { copy: true, cache, dryRun });
    expect(readFileSync(local, "utf8")).toBe("local");
    expect(report.replaced).toEqual([]);
    expect(report.warnings).toEqual([expect.stringContaining("local edits")]);
  }
});
