import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { isDiagnostic, resolveSource, type SkillSource } from "skills";
import { git } from "fleethosts/exec";
import type { Places } from "fleethosts/places";
import {
  errorMessage,
  type CachedClone,
  globBase,
  globFilter,
  inside,
  isRecord,
  nameKey,
  segmentProblem,
  tildify,
} from "../../io/index.ts";
import type { FileEntry } from "../files.ts";
import type { AgentKinds, CloneSource, GitSource, InPlaceSource, Source } from "../plan.ts";
import type { State } from "../state.ts";

// What a source's sync returns, and how the skills in a folder are found.

export interface SkillEntry {
  name: string;
  /** The folder agents link to. */
  dir: string;
  /** Folder inside the source, `/`-separated. */
  path?: string;
  /** A working clone's folder, which links in the skill may lead into when it is copied. */
  root?: string;
  /** A local copy kept even though it is no longer supplied by the source. */
  retainedRemoval?: true;
}

export type SourceStatus =
  | "installed"
  | "updated"
  | "unchanged"
  | "held"
  | "review"
  | "error"
  | "offline";

export interface SourceResult {
  id: string;
  kind: Source["kind"];
  status: SourceStatus;
  skills: SkillEntry[];
  from?: string;
  to?: string;
  /**
   * Changed files, for hooks: relative to the repository of a git source, to the package of an npm
   * source and to the folder of a local one; `<skill>/<file>` for a well-known index.
   */
  changed: string[];
  held?: { reason: string; files: string[] };
  /** Skills with an upstream change that was not applied. */
  pending: { skill: string; reason: "review" | "edited"; files: string[] }[];
  /** Vendored skills with local edits. */
  edited: { skill: string; files: string[] }[];
  added: string[];
  updated: string[];
  removed: string[];
  /**
   * Instruction files, subagents and commands, each with the agents it goes to, and the `mcp` and
   * `agentHooks` definition files.
   */
  files: FileEntry[];
  error?: string;
  warnings: string[];
  previewLimitation?: string;
}

export interface SourceContext {
  places: Places;
  signal?: AbortSignal;
  /** Where each agent reads each kind of file. */
  kinds: Readonly<Record<string, AgentKinds>>;
  offline: boolean;
  /** `--offline` was passed: a source never fetched is an error, not a note. */
  offlineRequested?: boolean;
  dryRun: boolean;
  /** Apply review-mode updates for this source. */
  apply: boolean;
  cacheDir: string;
  fetchGit?: (source: GitSource | CloneSource) => Promise<CachedClone>;
  storeDir: string;
  now: string;
  fileLinks?: State["links"];
}

export const SKILLS_OPTIONS = { telemetry: false } as const;

export const result = (source: Source, status: SourceStatus): SourceResult => ({
  id: source.id,
  kind: source.kind,
  status,
  skills: [],
  changed: [],
  pending: [],
  edited: [],
  added: [],
  updated: [],
  removed: [],
  files: [],
  warnings: [],
});

/** The result of a source whose sync threw. */
export const failedResult = (source: Source, error: string): SourceResult => ({
  ...result(source, "error"),
  error,
});

/** A source with nothing on this machine: an error when `--offline` was asked for, else a note. */
export function neverFetched(out: SourceResult, ctx: SourceContext, what: string) {
  if (ctx.offlineRequested) {
    out.status = "error";
    out.error = `never fetched (${what}), and --offline is set; run sync without it`;
  } else out.warnings.push(`${out.id}: never fetched (${what})`);
}

export interface Found {
  name: string;
  path?: string;
}

/**
 * Drops skills whose name cannot be a folder on every system, and the second of two names that
 * macOS and Windows would store in one folder, warning for each.
 */
export function plainNames(source: Source, found: readonly Found[], warnings: string[]): Found[] {
  const keys = new Map<string, string>();
  return found.filter((skill) => {
    const problem = segmentProblem(skill.name);
    if (problem) {
      warnings.push(`${source.id}: skipped the skill "${skill.name}": its name ${problem}`);
      return false;
    }
    const other = keys.get(nameKey(skill.name));
    if (other !== undefined) {
      warnings.push(
        `${source.id}: skipped the skill "${skill.name}": macOS and Windows store it in the same folder as "${other}"`,
      );
      return false;
    }
    keys.set(nameKey(skill.name), skill.name);
    return true;
  });
}

/** Applies a source's `skills` glob, `include` and `exclude` to what discovery found. */
export function select(source: Source, found: readonly Found[], warnings: string[]): Found[] {
  const glob = source.kind === "index" ? undefined : source.skills;
  const matches = glob ? globFilter(glob, `${source.id}: skills glob`) : undefined;
  let chosen = found.filter(
    (skill) => !matches || (skill.path !== undefined && matches(skill.path)),
  );
  // A name in the manifest finds its skill in any case or Unicode form, as a CLI argument does.
  const names = (list: readonly string[]) => new Set(list.map(nameKey));
  if (source.include) {
    const have = names(chosen.map((skill) => skill.name));
    for (const name of source.include)
      if (!have.has(nameKey(name)))
        warnings.push(`${source.id}: include names "${name}", which the source does not have`);
    const included = names(source.include);
    chosen = chosen.filter((skill) => included.has(nameKey(skill.name)));
  }
  if (source.exclude) {
    const excluded = names(source.exclude);
    chosen = chosen.filter((skill) => !excluded.has(nameKey(skill.name)));
  }
  return chosen;
}

/**
 * The folder a `skills` glob starts from, which must stay inside the source. A fetched source
 * cannot leave it through a link either; a folder on this machine may link elsewhere.
 */
function globRoot(root: string, glob: string | undefined, followLinks: boolean): string {
  const base = glob ? globBase(glob) : "";
  const dir = base ? join(root, base) : root;
  const escapes =
    !inside(root, dir) ||
    (!followLinks && existsSync(dir) && !inside(realpathSync(root), realpathSync(dir)));
  if (escapes) throw new Error(`the skills glob "${glob}" leaves the source`);
  return dir;
}

/**
 * Throws when a file or folder that `skills` reads to find skills in `dir` leads out of `root`
 * through a link: the files that configure discovery (skills.sh.json, plugin manifests, the
 * skills lock) and the folders they name. `skills` checks those folders by their names only, and
 * would read and install what a link there leads to.
 */
function checkDiscoveryPaths(root: string, dir: string) {
  const realRoot = realpathSync(root);
  const check = (path: string) => {
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      return; // A link to nothing: nothing to read through it.
    }
    if (!inside(realRoot, real))
      throw new Error(
        `${relative(root, path).split(sep).join("/") || "."} links out of the source, so it is not read`,
      );
  };
  const readConfig = (file: string): unknown => {
    const path = join(dir, file);
    check(path);
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return undefined;
    }
  };
  const stringItems = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  check(dir);
  readConfig("skills-lock.json");
  const config = readConfig("skills.sh.json");
  if (isRecord(config)) for (const path of stringItems(config.paths)) check(join(dir, path));
  // A plugin's folder, its skills folder, and each skill folder it lists, as `skills` reads them.
  const plugin = (base: string, skills: unknown) => {
    check(base);
    check(join(base, "skills"));
    for (const path of stringItems(skills)) {
      check(join(base, path));
      check(dirname(join(base, path)));
    }
  };
  const marketplace = readConfig(".claude-plugin/marketplace.json");
  if (isRecord(marketplace)) {
    const pluginRoot =
      isRecord(marketplace.metadata) && typeof marketplace.metadata.pluginRoot === "string"
        ? marketplace.metadata.pluginRoot
        : "";
    for (const entry of Array.isArray(marketplace.plugins) ? marketplace.plugins : [])
      if (isRecord(entry))
        plugin(
          join(dir, pluginRoot, typeof entry.source === "string" ? entry.source : ""),
          entry.skills,
        );
  }
  const manifest = readConfig(".claude-plugin/plugin.json");
  if (isRecord(manifest)) plugin(dir, manifest.skills);
}

/**
 * Skills that `handle`, discovered in `dir`, found through a link out of `root`: a skill folder
 * that is one, or sits in a folder `skills` searches by name that is one. Each is
 * named in a warning; the caller leaves them out.
 */
export function escapingSkills(
  source: Source,
  handle: SkillSource,
  dir: string,
  root: string,
  warnings: string[],
): Set<string> {
  const realRoot = realpathSync(root);
  const escaping = new Set<string>();
  for (const skill of handle.skills) {
    if (skill.path === undefined) continue;
    const folder = join(dir, skill.path);
    const leaves = (path: string) => {
      try {
        return !inside(realRoot, realpathSync(path));
      } catch {
        return true;
      }
    };
    if (leaves(join(folder, "SKILL.md")) && !leaves(folder)) {
      // `skills` 1.9 reads a SKILL.md link that leaves the source; 1.10 drops it, and `ownManifests` warns.
      escaping.add(skill.name);
      const text = manifestLeaves(source, relative(root, join(folder, "SKILL.md")));
      if (!warnings.includes(text)) warnings.push(text);
      continue;
    }
    if (!leaves(folder)) continue;
    escaping.add(skill.name);
    const rel = relative(root, folder).split(sep).join("/");
    warnings.push(
      source.kind === "clone"
        ? linksOutOfClone(source, rel)
        : `${source.id}: ${rel} links out of the source, so its skill "${skill.name}" is not read`,
    );
  }
  return escaping;
}

/**
 * Discovers skills in a folder through the `skills` package, limited to the `skills` glob's base
 * folder. Without `followLinks` (a folder the program fetched, or a working clone), what configures
 * discovery must stay inside `bound`, the source; the caller then leaves out `escapingSkills`.
 */
export async function discover(
  root: string,
  glob: string | undefined,
  skipped: string[] = [],
  followLinks = false,
  bound = root,
): Promise<SkillSource> {
  const dir = globRoot(root, glob, followLinks);
  if (!followLinks) checkDiscoveryPaths(bound, dir);
  return resolveSource(dir, {
    config: SKILLS_OPTIONS,
    onWarning: (warning) => {
      const data: unknown = warning.data;
      if (
        isDiagnostic(warning, "SKILLS_SKILL_SKIPPED") &&
        isRecord(data) &&
        typeof data.path === "string"
      )
        skipped.push(data.path);
    },
  });
}

/** The warning for a SKILL.md link that leaves the source. */
const manifestLeaves = (source: Source, file: string) => {
  const rel = file.split(sep).join("/");
  return source.kind === "clone"
    ? linksOutOfClone(source, rel)
    : `${source.id}: ${rel} links out of the source, so its skill is not read`;
};

/** The folders `skills` does not search into. */
const NOT_SEARCHED = new Set(["node_modules", ".git", "dist", "build", "__pycache__"]);

/**
 * Each SKILL.md under `dir` that is a file or a link to one, in the folders `skills` discovery
 * visits, with the file it resolves to.
 */
function manifestsUnder(dir: string) {
  const found: { file: string; real: string; link: boolean }[] = [];
  const walk = (current: string, depth: number, descend: boolean) => {
    const file = join(current, "SKILL.md");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat) {
      try {
        const real = realpathSync(file);
        if (statSync(real).isFile()) found.push({ file, real, link: stat.isSymbolicLink() });
      } catch {
        // A link to nothing is not a manifest.
      }
    }
    if (!descend || depth >= 5) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries)
      if (entry.isDirectory())
        walk(join(current, entry.name), depth + 1, !NOT_SEARCHED.has(entry.name));
  };
  walk(dir, 0, true);
  return found;
}

/**
 * Prepares the program's own copy of a source (a git cache, which nobody else reads) for `skills`
 * 1.10, which discovers a SKILL.md link only when it stays inside the folder discovery starts
 * from, the `skills` glob's base, and installs it only when it stays in its skill's folder. A link
 * to a file elsewhere in the source becomes a copy of that file. A link that leaves the source is
 * named in a warning, and counted in the result.
 */
export function ownManifests(source: Source, root: string, warnings: string[]): number {
  const glob = source.kind === "index" ? undefined : source.skills;
  const realRoot = realpathSync(root);
  let outward = 0;
  for (const { file, real, link } of manifestsUnder(join(root, glob ? globBase(glob) : ""))) {
    if (!link) continue;
    if (inside(realRoot, real)) {
      rmSync(file);
      copyFileSync(real, file);
    } else {
      outward++;
      const text = manifestLeaves(source, relative(root, file));
      if (!warnings.includes(text)) warnings.push(text);
    }
  }
  return outward;
}

/** The files `skills` reads, besides SKILL.md files, to find the skills in a folder. */
const DISCOVERY_FILES = [
  "skills-lock.json",
  "skills.sh.json",
  ".claude-plugin/marketplace.json",
  ".claude-plugin/plugin.json",
];

/**
 * `discover` for a folder in place. A SKILL.md link that leaves the glob's base but may be
 * followed is shown to `skills` as a file, in a skeleton that holds the folders with a SKILL.md,
 * and the files that configure discovery; the folder itself is never changed.
 */
async function discoverIn(
  source: InPlaceSource,
  root: string,
  skipped: string[],
  follow: boolean,
  warnings: string[],
): Promise<SkillSource> {
  const dir = globRoot(root, source.skills, follow);
  if (!existsSync(dir)) return discover(root, source.skills, skipped, follow);
  const realRoot = realpathSync(root);
  const realDir = realpathSync(dir);
  const manifests = manifestsUnder(dir).filter(({ file, link, real }) => {
    if (!link || follow || inside(realRoot, real)) return true;
    const text = manifestLeaves(source, relative(root, file));
    if (!warnings.includes(text)) warnings.push(text);
    return false;
  });
  if (manifests.every(({ real }) => inside(realDir, real)))
    return discover(root, source.skills, skipped, follow);
  if (!follow) checkDiscoveryPaths(root, dir);
  const skeleton = mkdtempSync(join(tmpdir(), "discover-"));
  const copy = (from: string, file: string) => {
    const to = join(skeleton, relative(root, file));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  };
  try {
    for (const { file, real } of manifests) copy(real, file);
    for (const name of DISCOVERY_FILES)
      if (statSync(join(dir, name), { throwIfNoEntry: false })?.isFile())
        copy(join(dir, name), join(dir, name));
    const handle = await discover(skeleton, source.skills, skipped, true);
    for (const [i, path] of skipped.entries()) skipped[i] = join(root, relative(skeleton, path));
    return {
      ...handle,
      dispose: async () => {
        await handle.dispose();
        rmSync(skeleton, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(skeleton, { recursive: true, force: true });
    throw error;
  }
}

/** Folders discovery does not look in: as in the `skills` package. */
const SKIP_DIRS = new Set([".git", "node_modules"]);

export interface LinkedFolder extends Found {
  path: string;
  /** The folder the link resolves to. */
  real: string;
}

/**
 * Where a skill folder that discovery could not see (a link, a submodule) may sit: what the
 * `skills` glob matches, or, without one, a folder beside a skill discovery found.
 */
function skillPlace(source: Source, found: readonly Found[]): (path: string) => boolean {
  const glob = source.kind === "index" ? undefined : source.skills;
  if (glob) return globFilter(glob, `${source.id}: skills glob`);
  const parents = new Set(
    found.flatMap((skill) =>
      skill.path === undefined || skill.path === "." ? [] : [posix.dirname(skill.path)],
    ),
  );
  return (path) => parents.has(posix.dirname(path));
}

/**
 * Skill folders that are links, which discovery does not follow. A link that resolves inside the
 * source is a skill; one that leaves it is not read (unless `outside`, for a folder of the user's
 * own) and is named in a warning. Links inside a skill are copied or dropped by `skills`.
 */
export function linkedFolders(
  source: Source,
  root: string,
  found: readonly Found[],
  warnings: string[],
  outside = false,
): LinkedFolder[] {
  const glob = source.kind === "index" ? undefined : source.skills;
  const place = skillPlace(source, found);
  const realRoot = realpathSync(root);
  const linked: LinkedFolder[] = [];
  const look = (dir: string, depth: number) => {
    if (depth > 5 || existsSync(join(dir, "SKILL.md"))) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (glob && !SKIP_DIRS.has(entry.name)) look(path, depth + 1);
        continue;
      }
      const rel = relative(root, path).split(sep).join("/");
      if (!entry.isSymbolicLink() || !place(rel)) continue;
      let real: string;
      try {
        real = realpathSync(path);
        if (!statSync(real).isDirectory()) continue;
      } catch {
        continue;
      }
      if (!outside && !inside(realRoot, real)) {
        warnings.push(
          source.kind === "clone"
            ? linksOutOfClone(source, rel)
            : `${source.id}: ${rel} links to a folder outside the source, so it is not read`,
        );
        continue;
      }
      // A link to a folder that holds it would make the skill contain itself.
      if (inside(real, realpathSync(dir))) continue;
      const file = join(real, "SKILL.md");
      if (existsSync(file))
        linked.push({ name: lenientName(file) ?? basename(path), path: rel, real });
    }
  };
  if (glob) look(globRoot(root, glob, outside), 0);
  else {
    const dirs = new Set(
      found.flatMap((skill) =>
        skill.path === undefined || skill.path === "." ? [] : [posix.dirname(skill.path)],
      ),
    );
    for (const dir of dirs) look(join(root, dir), 5);
  }
  return linked.filter((link) => !found.some((skill) => skill.name === link.name));
}

/** The warning for a path of a working clone that leads out of it, naming the opt-in. */
const linksOutOfClone = (source: CloneSource, rel: string) =>
  `${source.id}: ${rel} links outside ${tildify(source.path)}; add "followLinks": true to this source to use it`;

/** The submodules of a working clone. */
async function cloneSubmodules(dir: string): Promise<string[]> {
  const listed = await git(["ls-files", "--stage", "-z"], { cwd: dir, allowFail: true });
  if (listed.code !== 0) return [];
  return listed.stdout
    .split("\0")
    .filter((entry) => entry.startsWith("160000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

/**
 * A warning for each submodule where the `skills` glob looks and no skill is checked out: a
 * fetched source never has them, and a working clone has them after `git submodule update --init`.
 */
export function unfetchedSubmodules(
  places: Places,
  source: Source,
  root: string,
  found: readonly Found[],
  submodules: readonly string[],
  warnings: string[],
) {
  const place = skillPlace(source, found);
  for (const path of submodules) {
    if (!place(path) || existsSync(join(root, path, "SKILL.md"))) continue;
    warnings.push(
      source.kind === "clone"
        ? `${source.id}: ${path} is a git submodule that is not checked out, so its skills are not linked; run \`git submodule update --init\` in ${source.path}`
        : `${source.id}: ${path} is a git submodule, which ${places.program} does not fetch, so its skills are not linked`,
    );
  }
}

/** The `name:` of a SKILL.md whose frontmatter is not valid YAML, read line by line. */
function lenientName(file: string): string | undefined {
  const frontmatter = readFileSync(file, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
  return frontmatter?.match(/^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m)?.[1];
}

export const withBase = (glob: string | undefined, path: string | undefined) => {
  const base = glob ? globBase(glob) : "";
  if (path === undefined) return undefined;
  if (!base) return path;
  return path === "." ? base : `${base}/${path}`;
};

export async function discoverInPlace(
  places: Places,
  source: InPlaceSource,
  root: string,
  warnings: string[],
): Promise<SkillEntry[]> {
  const skipped: string[] = [];
  // A working clone's links stay inside it unless the root manifest says to follow them.
  const follow = source.kind === "local" || source.followLinks;
  let handle: SkillSource | undefined;
  try {
    handle = await discoverIn(source, root, skipped, follow, warnings);
  } catch (error) {
    const why: string[] = [];
    if (
      !isDiagnostic(error, "SKILLS_NO_VALID_SKILLS") ||
      (skipped.length === 0 && linkedFolders(source, root, [], why, follow).length === 0)
    ) {
      // Links that lead out were all there was: name them and the rule, not just "no skills".
      if (why.length > 0) warnings.push(...why);
      // A source of files alone has no skills to find.
      else if (!(source.files && isDiagnostic(error, "SKILLS_NO_VALID_SKILLS")))
        warnings.push(
          `${source.id}: ${errorMessage(error)}${source.kind === "clone" && /leaves the source|links out of the source/.test(errorMessage(error)) ? `; add "followLinks": true to this source to use it` : ""}`,
        );
      return [];
    }
  }
  try {
    const escaping =
      handle && !follow
        ? escapingSkills(source, handle, join(root, globBase(source.skills ?? "")), root, warnings)
        : new Set();
    const found: Found[] = (handle?.skills ?? [])
      .filter((skill) => !escaping.has(skill.name))
      .map((skill) => ({
        name: skill.name,
        path: withBase(source.skills, skill.path),
      }));
    // Without followLinks, a skill folder and its SKILL.md stay in the clone, links followed:
    // `escapingSkills` judges only the folders `skills` accepted.
    const realRoot = realpathSync(root);
    const leaves = (path: string, rel: string) => {
      if (follow) return false;
      let real: string;
      try {
        real = realpathSync(path);
      } catch {
        return false; // A link to nothing: nothing to read through it.
      }
      if (inside(realRoot, real)) return false;
      warnings.push(linksOutOfClone(source, rel));
      return true;
    };
    // Agents read a SKILL.md that `skills` rejects (Claude Code parses frontmatter leniently),
    // so a folder in place is linked anyway rather than dropped.
    for (const file of skipped) {
      const dir = dirname(file);
      const path = relative(root, dir).split(sep).join("/");
      if (path.startsWith("..") || isAbsolute(path)) continue;
      if (leaves(dir, path || ".")) continue;
      const name = lenientName(file) ?? basename(dir);
      if (found.some((skill) => skill.name === name)) continue;
      found.push({ name, path: path || "." });
      warnings.push(
        `${source.id}: ${path}/SKILL.md frontmatter is not valid YAML; linked anyway, but tools that parse it strictly skip ${name}`,
      );
    }
    found.push(...linkedFolders(source, root, found, warnings, follow));
    const contained = found.filter((skill) => {
      const path = skill.path && skill.path !== "." ? skill.path : "";
      const dir = path ? join(root, path) : root;
      return !leaves(join(dir, "SKILL.md"), path ? `${path}/SKILL.md` : "SKILL.md");
    });
    if (source.kind === "clone")
      unfetchedSubmodules(places, source, root, contained, await cloneSubmodules(root), warnings);
    return select(source, plainNames(source, contained, warnings), warnings).map((skill) => ({
      name: skill.name,
      path: skill.path,
      dir: skill.path && skill.path !== "." ? join(root, skill.path) : root,
      // A folder of the user's own may link anywhere, as in `linkedFolders`.
      ...(follow ? {} : { root }),
    }));
  } finally {
    await handle?.dispose();
  }
}
