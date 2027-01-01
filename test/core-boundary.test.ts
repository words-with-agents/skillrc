// skillrc is the core another program, such as fleetrc, builds on, and knows nothing of
// it. Each entry names a built file and the source folder it comes from. The build keeps one file
// per module (dist/io.mjs re-exports dist/io/*.mjs), so a check of an entry walks what it imports.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

const packageDir = fileURLToPath(new URL("../", import.meta.url));

const CORE = [
  { dist: ["io.mjs", "io.d.mts"], src: "src/io" },
  { dist: ["definitions.mjs", "definitions.d.mts"], src: "src/definitions" },
  { dist: ["sync.mjs", "sync.d.mts"], src: "src/sync" },
];

/** Names that belong to fleetrc, the program, and loadsheet, where this code came from. */
const PROGRAM_NAMES = /fleetrc|loadsheet/i;

/** Relative specifiers a file imports or re-exports, statically or with `import()`. */
function relativeImports(text: string): string[] {
  const found: string[] = [];
  for (const [, , specifier] of text.matchAll(
    /(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.{1,2}\/[^"']+)\1/g,
  ))
    found.push(specifier!);
  return found;
}

/** Every built file `entry` reaches, itself included. */
function reachable(entry: string): string[] {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const specifier of relativeImports(readFileSync(file, "utf8"))) {
      const target = resolve(dirname(file), specifier);
      // A declaration file names a module by its .mjs; the types are in its .d.mts.
      visit(file.endsWith(".d.mts") ? target.replace(/\.mjs$/, ".d.mts") : target);
    }
  };
  visit(join(packageDir, "dist", entry));
  return [...seen];
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

describe("core boundary", () => {
  it("uses the bundled skills without installing a second copy", () => {
    const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    expect(pkg.dependencies).not.toHaveProperty("skills");
    expect(reachable("sync.mjs").some((file) => file.includes(join("vendor", "skills")))).toBe(
      true,
    );
  });

  for (const { dist, src } of CORE) {
    for (const entry of dist)
      it(`dist/${entry} and what it imports never name fleetrc or loadsheet`, () => {
        expect(existsSync(join(packageDir, "dist", entry)), "build the package first").toBe(true);
        const named = reachable(entry).flatMap((file) =>
          readFileSync(file, "utf8")
            .split("\n")
            .flatMap((line, at) =>
              PROGRAM_NAMES.test(line)
                ? [`${relative(packageDir, file)}:${at + 1}: ${line.trim().slice(0, 160)}`]
                : [],
            ),
        );
        expect(named).toEqual([]);
      });

    it(`${src} imports nothing from outside the core`, () => {
      const root = join(packageDir, src);
      const core = CORE.map((entry) => join(packageDir, entry.src));
      const outside = sourceFiles(root).flatMap((file) =>
        relativeImports(readFileSync(file, "utf8"))
          .filter((specifier) => {
            const target = resolve(dirname(file), specifier);
            return !core.some((folder) => target === folder || target.startsWith(folder + sep));
          })
          .map((specifier) => `${relative(packageDir, file)} imports ${specifier}`),
      );
      expect(outside).toEqual([]);
    });
  }

  it("src holds the core folders and nothing else", () => {
    const folders = CORE.map((entry) => entry.src.replace("src/", ""));
    expect(readdirSync(join(packageDir, "src")).sort()).toEqual(folders.sort());
  });
});
