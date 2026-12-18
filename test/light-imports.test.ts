// A program that bundles the core, such as fleetrc, runs some of it where it must start fast: an
// agent's session hook imports a few helpers to decide whether to start a sync. The build keeps one
// file per source module and the package declares no side effects, so a bundler takes from an
// entry's barrel only the modules that define what the caller imports, and what those import. This
// guards that those modules never reach the code a sync fetches with: tar, the npm fetcher and the
// git cache.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

const packageDir = fileURLToPath(new URL("../", import.meta.url));
const dist = join(packageDir, "dist");

/**
 * What fleetrc's session hook (its src/hook.ts and the modules it loads) imports from the core.
 * Its places come from fleethosts/places.
 */
const LIGHT = {
  "io.mjs": [
    "isRecord",
    "lockText",
    "lstat",
    "readJsonOrNothing",
    "readLock",
    "readTargetManifest",
    "samePath",
    "syncRunning",
    "takeLock",
    "xdgDir",
  ],
  "sync.mjs": ["FILE_KINDS"],
};

/** Built modules only a sync needs. */
const HEAVY = ["io/tar.mjs", "io/npm.mjs", "io/gitcache.mjs", "vendor/skills/dist/index.mjs"].map(
  (file) => normalize(file),
);
/** Packages only a sync needs. */
const HEAVY_PACKAGES = ["tar"];

/** Each `import … from "…"` and `export … from "…"` of a built file: what loads with it. */
function staticImports(file: string): { names: string[]; specifier: string }[] {
  return [
    ...readFileSync(file, "utf8").matchAll(
      /^(?:import|export)\s*(?:\{([^}]*)\}|[^"';]*?)\s*from\s*"([^"]+)"|^import\s*"([^"]+)"/gm,
    ),
  ].map(([, names, from, bare]) => ({
    names: (names ?? "")
      .split(",")
      .map((name) => name.trim().split(/\s+as\s+/)[0]!)
      .filter(Boolean),
    specifier: (from ?? bare)!,
  }));
}

/** The built module an entry's barrel takes `name` from. */
function definingModule(entry: string, name: string): string | undefined {
  const barrel = join(dist, entry);
  const found = staticImports(barrel).find((item) => item.names.includes(name));
  return found && resolve(dirname(barrel), found.specifier);
}

/** Every built file and package that loads with `files`, the files included. */
function closure(files: string[]): { modules: string[]; packages: string[] } {
  const modules = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string) => {
    if (modules.has(file)) return;
    modules.add(file);
    for (const { specifier } of staticImports(file)) {
      if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier));
      else if (!specifier.startsWith("node:")) packages.add(specifier);
    }
  };
  files.forEach(visit);
  return {
    modules: [...modules].map((file) => relative(dist, file)).sort(),
    packages: [...packages].sort(),
  };
}

describe("a light import", () => {
  it("is possible because the package declares no side effects", () => {
    const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
      sideEffects?: unknown;
    };
    expect(manifest.sideEffects).toBe(false);
  });

  it("comes from a module of its own, not from the whole entry", () => {
    expect(existsSync(join(dist, "io.mjs")), "build the package first").toBe(true);
    const missing = Object.entries(LIGHT).flatMap(([entry, names]) =>
      names.filter((name) => !definingModule(entry, name)).map((name) => `${entry}: ${name}`),
    );
    expect(missing).toEqual([]);
  });

  it("loads no tar, npm or git cache code", () => {
    const modules = Object.entries(LIGHT).flatMap(([entry, names]) =>
      names.map((name) => definingModule(entry, name)!),
    );
    const loaded = closure(modules);
    expect(loaded.modules.filter((module) => HEAVY.includes(module))).toEqual([]);
    expect(loaded.packages.filter((name) => HEAVY_PACKAGES.includes(name))).toEqual([]);
    // The heavy modules exist under these names, so the check above can fail.
    expect(HEAVY.filter((module) => !existsSync(join(dist, module)))).toEqual([]);
    const io = closure([join(dist, "io.mjs")]);
    expect(io.packages.filter((name) => HEAVY_PACKAGES.includes(name))).toEqual([]);
    const sync = closure([join(dist, "sync.mjs")]);
    expect(sync.modules).toEqual(expect.arrayContaining(HEAVY));
    expect(sync.packages).toEqual(expect.arrayContaining(HEAVY_PACKAGES));
  });
});
