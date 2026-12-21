// Needs `pnpm build` first: checks that every named type referenced by the public signatures of
// `skillrc/io`, `skillrc/definitions` and `skillrc/sync` is exported from its entry and emits
// portable declaration files without internal `dist/` path leaks.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";

const packageDir = fileURLToPath(new URL("../", import.meta.url));

it("exports all public API types cleanly for consumer declaration emit", () => {
  const dir = mkdtempSync(join(tmpdir(), "skillrc-dist-types-"));
  try {
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    symlinkSync(packageDir, join(dir, "node_modules", "skillrc"), "dir");
    symlinkSync(
      join(packageDir, "node_modules", "@types"),
      join(dir, "node_modules", "@types"),
      "dir",
    );
    symlinkSync(
      join(packageDir, "node_modules", "fleethosts"),
      join(dir, "node_modules", "fleethosts"),
      "dir",
    );
    symlinkSync(
      join(packageDir, "node_modules", "whohosts"),
      join(dir, "node_modules", "whohosts"),
      "dir",
    );

    writeFileSync(
      join(dir, "index.ts"),
      [
        'import * as io from "skillrc/io";',
        'import * as definitions from "skillrc/definitions";',
        'import * as sync from "skillrc/sync";',
        "",
        "export type PublicIoTypes = [",
        "  io.ConfigFormat,",
        "  io.KeyPath,",
        "  io.ConfigEditOptions,",
        "  io.ConfigEditResult,",
        "  io.EntryState,",
        "  io.DroppedLink,",
        "  io.Collision,",
        "  io.LinkKind,",
        "  io.LinkRecord,",
        "  io.TargetManifest,",
        "  io.LockHolder,",
        "  io.LockOptions,",
        "  io.TarFile,",
        "  io.TomlTableResult,",
        "];",
        "",
        "export type PublicDefinitionTypes = [",
        "  definitions.CatalogModel,",
        "  definitions.CatalogOverrides,",
        "];",
        "",
        "export type PublicSyncTypes = [",
        "  sync.Forked,",
        "  sync.FileTarget,",
        "  sync.FileEntry,",
        "  sync.ItemKind,",
        "  sync.SkillRecord,",
        "  sync.InstalledCopy,",
        "  sync.PendingUpdate,",
        "  sync.SourceState,",
        "  sync.FileItems,",
        "  sync.FileLink,",
        "  sync.ForkState,",
        "  sync.OwnedEntry,",
        "  sync.SkillChanges,",
        "  sync.MergeConflict,",
        "  sync.MergeResult,",
        "  sync.SkillEntry,",
        "  sync.SourceStatus,",
        "  sync.Found,",
        "];",
        "",
        'export const callEdit = (p: io.Places) => io.editConfigFile(p, "a.json", () => []);',
        'export const callToml = (p: io.Places) => io.setTomlTable(p, "", "t", "n", {});',
        "export const callReadLock = (file: string) => io.readLock(file);",
        "export const callReadManifest = (p: io.Places, d: string) => io.readTargetManifest(p, d);",
        "export const callMakeLink = (p: io.Places, l: Pick<io.DesiredLink, 'target' | 'root'>, path: string) => io.makeLink(p, l, path, false);",
        "export const callCopyResolved = (p: io.Places, from: string, to: string) => io.copyResolved(p, from, to);",
        "export const callCollisions = (paths: readonly string[]) => io.collisions(paths);",
        "export const callReadTar = (p: io.Places, archive: Uint8Array) => io.readTarFiles(p, archive);",
        "export const callCodexModel = <T extends definitions.CatalogModel>(m: T) => definitions.codexModelWith(m, {});",
        "export const callMerge = (p: io.Places, plan: sync.Plan, n: string, opts: Parameters<typeof sync.mergeSkill>[3]) => sync.mergeSkill(p, plan, n, opts);",
        "export const callFork = (p: io.Places, plan: sync.Plan, n: string, opts: Parameters<typeof sync.forkSkill>[3]) => sync.forkSkill(p, plan, n, opts);",
        "export const callSkillRecord = (entry: unknown) => sync.skillRecord(entry);",
        "export const callSelect = (source: sync.Source, found: readonly sync.Found[], w: string[]) => sync.select(source, found, w);",
        "",
      ].join("\n"),
    );

    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          module: "nodenext",
          moduleResolution: "nodenext",
          target: "esnext",
          declaration: true,
          emitDeclarationOnly: true,
          outDir: "./out",
          types: ["node"],
        },
        files: ["index.ts"],
      }),
    );

    const tsc = join(packageDir, "node_modules/typescript/bin/tsc");
    execFileSync(process.execPath, [tsc, "-p", join(dir, "tsconfig.json")]);
    const emitted = readFileSync(join(dir, "out/index.d.ts"), "utf8");
    expect(emitted).not.toMatch(/\/dist\/(?:io|definitions|sync)\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
