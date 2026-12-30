import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vite-plus/test";
import {
  createLinkTargetCache,
  linkTarget,
  linkTargetDir,
  readTargetManifest,
  recordFile,
} from "../src/io/linker.ts";
import { dirSnapshot } from "../src/io/fs.ts";
import { places, scratch } from "./places.ts";

vi.mock("node:fs", { spy: true });

it.skipIf(process.platform === "win32")("resolves links through a symlinked agent home", () => {
  const project = scratch();
  const target = join(project, "source");
  mkdirSync(target);
  symlinkSync(scratch(), join(project, ".agent"), "dir");
  const dir = join(project, ".agent", "skills");
  const report = linkTargetDir(places(), dir, [{ name: "note", target, source: "mine" }], {
    project,
  });
  expect(report.errors).toEqual([]);
  expect(realpathSync(join(dir, "note"))).toBe(target);
});

it("leaves a skill link the user redirected between syncs", () => {
  const dir = scratch();
  const link = { name: "note", target: scratch(), source: "mine" };
  linkTargetDir(places(), dir, [link]);
  const path = join(dir, link.name);
  const own = scratch();
  unlinkSync(path);
  symlinkSync(own, path, "junction");

  for (const dryRun of [true, false]) {
    const report = linkTargetDir(places(), dir, [link], { dryRun });
    expect(report.foreign).toEqual(["note"]);
    expect(report.replaced).toEqual([]);
    expect(linkTarget(path)).toBe(own);
  }
  expect(readTargetManifest(places(), dir).links.note).toBeUndefined();
});

it("keeps and reports a link when the source moves again after an interrupted sync", () => {
  const dir = scratch();
  const sync = (target: string) =>
    linkTargetDir(places(), dir, [{ name: "note", target, source: "mine" }]);
  sync(scratch());
  const file = join(dir, recordFile(places()));
  const previous = readFileSync(file);
  const installed = scratch();
  sync(installed);
  writeFileSync(file, previous); // The sync stopped before recording the new destination.

  const next = scratch();
  const path = join(dir, "note");
  const report = sync(next);
  expect(report.foreign).toEqual(["note"]);
  expect(linkTarget(path)).toBe(installed);
  expect(report.warnings[0]).toContain("delete the link and sync again");
  unlinkSync(path);
  expect(sync(next).created).toEqual(["note"]);
  expect(linkTarget(path)).toBe(next);
});

function linkInPlaceOfCopy() {
  const dir = scratch();
  const link = { name: "note", target: scratch(), source: "mine" };
  linkTargetDir(places(), dir, [link], { copy: true });
  const path = join(dir, link.name);
  rmSync(path, { recursive: true });
  symlinkSync(link.target, path, "junction");
  return { dir, link, path };
}

it("keeps a hand-made link to the source when pruning a recorded copy", () => {
  const { dir, link, path } = linkInPlaceOfCopy();
  for (const dryRun of [true, false]) {
    const report = linkTargetDir(places(), dir, [], { dryRun });
    expect(report.removed).toEqual([]);
    expect(linkTarget(path)).toBe(link.target);
  }
});

it("adopts a matching link in place of a copy when switching to links", () => {
  const { dir, link } = linkInPlaceOfCopy();
  linkTargetDir(places(), dir, [link]);
  expect(readTargetManifest(places(), dir).links.note?.kind).toBe(
    process.platform === "win32" ? "junction" : "symlink",
  );
  expect(linkTargetDir(places(), dir, []).removed).toEqual(["note"]);
});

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

it("lists a folder once for all its hand-made skills, also between new links", () => {
  const dir = join(scratch(), "agent");
  const target = scratch();
  const names = Array.from({ length: 20 }, (_, i) => `skill-${i}`);
  for (const [i, name] of names.entries()) {
    if (i % 4 === 0) mkdirSync(join(dir, name), { recursive: true });
    else if (i % 4 === 1) writeFileSync(join(dir, name), "");
    else if (i % 4 === 2)
      symlinkSync(scratch(), join(dir, name), process.platform === "win32" ? "junction" : "dir");
  }
  const foreign = names.filter((_, i) => i % 4 !== 3);
  const links = names.map((name) => ({ name, target, source: "test" }));

  for (const dryRun of [true, false]) {
    vi.mocked(readdirSync).mockClear();
    const report = linkTargetDir(places(), dir, links, { dryRun });
    const reads = vi.mocked(readdirSync).mock.calls.filter(([path]) => path === dir);
    expect(report.foreign).toEqual(foreign);
    expect(report.created).toEqual(names.filter((_, i) => i % 4 === 3));
    expect(report.warnings).toHaveLength(foreign.length);
    for (const [i, name] of foreign.entries())
      expect(report.warnings[i]).toContain(join(dir, name));
    // A real run also lists the folder once to finish interrupted renames.
    expect(reads.length).toBe(dryRun ? 1 : 2);
  }
});
