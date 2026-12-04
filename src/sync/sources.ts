import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { installSkills, isDiagnostic, resolveSource, type SkillSource } from "skills";
import { skillsFetch, withSkillsFetch } from "./skills-fetch.ts";
import { git, GitError, gitOut, hasControllingTerminal } from "fleethosts/exec";
import type { Places } from "fleethosts/places";
import {
  assertSegment,
  type CachedClone,
  changedFiles,
  changedModes,
  cloneKey,
  collisions,
  copyExecuteBits,
  copyResolved,
  countCopies,
  dict,
  executables,
  type FetchBudget,
  fetchClone,
  fetchNpm,
  GIT_FOLDER,
  gitUrl,
  globBase,
  globFilter,
  guardedFetch,
  hashDir,
  type Hashes,
  inside,
  isCommitRef,
  isRecord,
  listFiles,
  nameKey,
  parseNpmSpec,
  readJsonOrNothing,
  recoverReplaced,
  type Refusal,
  refusals,
  removeUnchanged,
  renameFolder,
  replaceDir,
  replaceUnchanged,
  sameTree,
  segmentProblem,
  sha256,
  SKILL_LIMITS,
  skillBudget,
  SkillTooLargeError,
  tarFileSizes,
  createCappedFetch,
  withGitTree,
  writeJson,
  zipEntries,
  tildify,
} from "../io/index.ts";
import {
  dropEmptyKind,
  type FileEntry,
  type FileLister,
  type FileTarget,
  findFileItems,
  itemId,
  itemName,
  itemPath,
  pathsLister,
  targetPath,
  treeLister,
} from "./files.ts";
import {
  type AgentKinds,
  type CloneSource,
  type GitSource,
  type InPlaceSource,
  isFileKind,
  ITEM_KINDS,
  type ItemKind,
  type Source,
  type VendoredSource,
} from "./plan.ts";
import { teamGitProblem, teamUrlProblem } from "./teamurl.ts";
import type { FileItems, InstalledCopy, PendingUpdate, SourceState, State } from "./state.ts";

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

const SKILLS_OPTIONS = { telemetry: false } as const;

const result = (source: Source, status: SourceStatus): SourceResult => ({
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

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The result of a source whose sync threw. */
export const failedResult = (source: Source, error: string): SourceResult => ({
  ...result(source, "error"),
  error,
});

/** A source with nothing on this machine: an error when `--offline` was asked for, else a note. */
function neverFetched(out: SourceResult, ctx: SourceContext, what: string) {
  if (ctx.offlineRequested) {
    out.status = "error";
    out.error = `never fetched (${what}), and --offline is set; run sync without it`;
  } else out.warnings.push(`${out.id}: never fetched (${what})`);
}

interface Found {
  name: string;
  path?: string;
}

/**
 * Drops skills whose name cannot be a folder on every system, and the second of two names that
 * macOS and Windows would store in one folder, warning for each.
 */
function plainNames(source: Source, found: readonly Found[], warnings: string[]): Found[] {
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
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  check(dir);
  readConfig("skills-lock.json");
  const config = readConfig("skills.sh.json");
  if (isRecord(config)) for (const path of strings(config.paths)) check(join(dir, path));
  // A plugin's folder, its skills folder, and each skill folder it lists, as `skills` reads them.
  const plugin = (base: string, skills: unknown) => {
    check(base);
    check(join(base, "skills"));
    for (const path of strings(skills)) {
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
function escapingSkills(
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
    // A SKILL.md that is a link is `linkedSkillMds`'s to judge.
    let leaves: boolean;
    try {
      leaves = !inside(realRoot, realpathSync(folder));
    } catch {
      leaves = true;
    }
    if (!leaves) continue;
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
async function discover(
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

/** Folders discovery does not look in: as in the `skills` package. */
const SKIP_DIRS = new Set([".git", "node_modules"]);

interface LinkedFolder extends Found {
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
function linkedFolders(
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
function unfetchedSubmodules(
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

const withBase = (glob: string | undefined, path: string | undefined) => {
  const base = glob ? globBase(glob) : "";
  if (path === undefined) return undefined;
  if (!base) return path;
  return path === "." ? base : `${base}/${path}`;
};

async function discoverInPlace(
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
    handle = await discover(root, source.skills, skipped, follow);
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
          `${source.id}: ${message(error)}${source.kind === "clone" && /leaves the source|links out of the source/.test(message(error)) ? `; add "followLinks": true to this source to use it` : ""}`,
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
      if (follow || source.kind !== "clone") return false;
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

// ---------------------------------------------------------------------------
// Working clones and local folders: linked in place.

function parsePorcelain(output: string): string[] {
  const files: string[] = [];
  const entries = output.split("\0").values();
  for (const entry of entries) {
    if (entry.length < 4) continue;
    files.push(entry.slice(3));
    // Renames and copies are followed by their original path.
    if (entry[0] === "R" || entry[0] === "C") files.push(entries.next().value ?? "");
  }
  return files.filter(Boolean);
}

export async function syncClone(
  source: CloneSource,
  state: SourceState,
  ctx: SourceContext,
): Promise<SourceResult> {
  const out = result(source, "unchanged");
  const dir = source.path;
  if (!existsSync(join(dir, ".git"))) {
    if (ctx.offline) {
      out.status = "offline";
      neverFetched(out, ctx, `${dir} is not cloned yet`);
      if (existsSync(dir))
        out.skills = await discoverInPlace(ctx.places, source, dir, out.warnings);
      return out;
    }
    if (ctx.dryRun) {
      out.status = "installed";
      if (lstatSync(dir, { throwIfNoEntry: false })) {
        out.previewLimitation = `${source.id}: ${dir} exists and is not a git repository`;
        out.skills = await discoverInPlace(ctx.places, source, dir, out.warnings);
      } else {
        out.warnings.push(`${source.id}: ${dir} is not cloned yet; sync clones it`);
        // What the clone will hold, read from the repository through the (dry run's) git cache,
        // so a plan counts the skills the clone brings.
        try {
          const upstream = await (ctx.fetchGit?.(source) ??
            fetchGitSource(ctx.places, source, ctx.cacheDir));
          out.skills = await discoverInPlace(ctx.places, source, upstream.dir, out.warnings);
          out.to = upstream.commit;
        } catch (error) {
          out.warnings.push(`${source.id}: cannot read ${gitUrl(source.git)}: ${message(error)}`);
        }
      }
      return out;
    }
    try {
      if (lstatSync(dir, { throwIfNoEntry: false }))
        throw new Error(`${dir} exists and is not a git repository`);
      await cloneAt(source, dir);
      await nameClashes(ctx.places, source, dir, out.warnings, true);
      out.status = "installed";
      out.to = await gitOut(["rev-parse", "HEAD"], dir);
      out.changed = (await gitOut(["ls-files", "-z"], dir)).split("\0").filter(Boolean);
    } catch (error) {
      out.status = "error";
      out.error = message(error);
      return out;
    }
  } else {
    try {
      const before = await gitOut(["rev-parse", "HEAD"], dir);
      out.from = before;
      out.to = before;
      if (!state.commit)
        out.changed = (await gitOut(["ls-files", "-z"], dir)).split("\0").filter(Boolean);
      const clashes = await nameClashes(ctx.places, source, dir, out.warnings, !ctx.dryRun);
      if (ctx.offline) out.status = "offline";
      else await updateClone(source, dir, before, ctx, out, clashes);
    } catch (error) {
      // The clone is still on disk (git may be missing or broken): keep linking what it has.
      out.status = "error";
      out.error = message(error);
      out.changed = [];
      out.skills = await discoverInPlace(ctx.places, source, dir, out.warnings);
      return out;
    }
  }
  state.commit = out.to;
  state.fetchedAt = ctx.now;
  out.skills = await discoverInPlace(ctx.places, source, dir, out.warnings);
  return out;
}

/** Clones a working clone at its `ref`: a branch or tag, or else a commit, checked out detached. */
export async function cloneAt(source: Pick<CloneSource, "git" | "ref">, dir: string, runGit = git) {
  const url = gitUrl(source.git);
  const clone = (ref?: string) =>
    runGit(["clone", "--quiet", ...(ref ? ["--branch", ref] : []), "--", url, dir], {
      timeoutMs: 600_000,
      allowFail: true,
      keepTerminal: true,
    });
  const ref = source.ref;
  let cloned = await clone(ref);
  if (cloned.code === 0 || !ref || !isCommitRef(ref)) {
    if (cloned.code !== 0)
      throw new GitError(["clone", ...(ref ? ["--branch", ref] : []), "--", url, dir], cloned);
    return;
  }
  cloned = await clone();
  if (cloned.code !== 0) throw new GitError(["clone", "--", url, dir], cloned);
  try {
    const commit = await findCommit(dir, ref, runGit);
    if (!commit) throw new Error(`${url} has no branch, tag or commit ${ref}`);
    await runGit(["checkout", "--quiet", "--detach", commit], { cwd: dir });
  } catch (error) {
    // Nobody worked in a clone made a moment ago, and left on the default branch it would follow it.
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Checks what live sync can actually link before init removes a personal copy. */
export async function confirmCloneSkills(
  places: Places,
  source: CloneSource,
  scratch: string,
  previewCommit: string | undefined,
): Promise<Set<string>> {
  if (!previewCommit) return new Set();
  const existing = existsSync(join(source.path, ".git"));
  const probe = join(scratch, "checkout");
  if (!existing || source.ref) {
    const hooks = join(scratch, "empty-hooks");
    mkdirSync(hooks);
    await cloneAt(source, probe, (args, options) =>
      git(["-c", `core.hooksPath=${hooks}`, ...args], options),
    );
    if ((await gitOut(["rev-parse", "HEAD"], probe)) !== previewCommit) return new Set();
  }
  if (existing && source.ref) {
    const checkout = async (dir: string) => {
      const commit = await gitOut(["rev-parse", "HEAD"], dir);
      const head = await git(["symbolic-ref", "--quiet", "HEAD"], { cwd: dir, allowFail: true });
      if (head.code === 1) return [commit];
      if (head.code !== 0) throw new Error(`cannot read the checked-out branch in ${dir}`);
      const [remote, ref] = (
        await gitOut(
          [
            "for-each-ref",
            "--format=%(upstream:remotename)%00%(upstream:remoteref)",
            head.stdout.trim(),
          ],
          dir,
        )
      ).split("\0");
      if (!remote || !ref) throw new Error(`the checked-out branch in ${dir} has no upstream`);
      return [commit, ref, await gitOut(["remote", "get-url", "--", remote], dir)];
    };
    const expected = await checkout(probe);
    const actual = await checkout(source.path);
    if (expected.length !== actual.length || expected.some((part, index) => part !== actual[index]))
      return new Set();
  }
  const skills = await discoverInPlace(places, source, existing ? source.path : probe, []);
  return new Set(skills.map((skill) => skill.name));
}

/** The commit a ref names in a clone, fetching it from origin when the clone does not have it. */
async function findCommit(dir: string, ref: string, runGit = git): Promise<string | undefined> {
  const resolve = async () => {
    const found = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      cwd: dir,
      allowFail: true,
    });
    return found.code === 0 ? found.stdout.trim() : undefined;
  };
  const known = await resolve();
  if (known) return known;
  // A commit on no branch is fetched by its full id; a shorter one can only be looked up locally.
  if (ref.length !== 40) return undefined;
  const fetched = await runGit(["fetch", "--quiet", "--", "origin", ref], {
    cwd: dir,
    allowFail: true,
    timeoutMs: 300_000,
    keepTerminal: true,
  });
  return fetched.code === 0 ? resolve() : undefined;
}

/**
 * A working clone pinned to a commit stays on it: nothing is fast-forwarded. When the manifest
 * names another commit, the clone moves to it unless local edits touch files that differ.
 */
async function updatePinned(
  source: CloneSource,
  ref: string,
  dir: string,
  before: string,
  ctx: SourceContext,
  out: SourceResult,
  clashes: Clashes,
) {
  if (before.startsWith(ref.toLowerCase())) return;
  if (ctx.dryRun) {
    out.warnings.push(`${source.id}: ${dir} is at ${before.slice(0, 7)}; sync checks out ${ref}`);
    if (source.update !== "review" || ctx.apply)
      out.previewLimitation = `${source.id}: checking out ${ref} in the working clone may change destinations not reflected in the preview`;
    return;
  }
  let commit = await findCommit(dir, ref);
  if (!commit) {
    await git(["fetch", "--quiet", "--", "origin"], {
      cwd: dir,
      timeoutMs: 300_000,
      keepTerminal: true,
    });
    commit = await findCommit(dir, ref);
  }
  if (!commit) {
    out.status = "error";
    out.error = `${gitUrl(source.git)} has no branch, tag or commit ${ref}`;
    return;
  }
  const incoming = (await gitOut(["diff", "--name-only", "-z", "HEAD", commit], dir))
    .split("\0")
    .filter(Boolean);
  if (source.update === "review" && !ctx.apply) {
    out.status = "review";
    out.pending = [{ skill: "*", reason: "review", files: incoming }];
    return;
  }
  const dirty = await localEdits(dir, clashes);
  const overlap = incoming.filter((file) => dirty.has(file));
  if (overlap.length > 0) {
    out.status = "held";
    out.held = {
      reason: "local edits touch files that differ at the pinned commit",
      files: overlap,
    };
    return;
  }
  let moved = await git(["checkout", "--quiet", "--detach", commit], { cwd: dir, allowFail: true });
  if (moved.code !== 0 && incoming.some((file) => clashes.has(file)))
    moved = await moveAroundClashes(dir, commit, incoming, clashes);
  if (moved.code !== 0) {
    out.status = "held";
    out.held = { reason: moved.stderr.trim() || "git checkout failed", files: [] };
    return;
  }
  out.status = "updated";
  out.to = commit;
  out.changed = [...new Set([...out.changed, ...incoming])];
}

async function fetchAllUsesOnlyUpstream(dir: string, remote: string): Promise<boolean> {
  const remotes = await git(["remote"], { cwd: dir, allowFail: true });
  if (remotes.code !== 0 || remotes.stdout.trim() !== remote) return false;
  const skip = await git(
    ["config", "--type=bool", "--get-regexp", "^remote\\..*\\.(skipdefaultupdate|skipfetchall)$"],
    { cwd: dir, allowFail: true },
  );
  if (skip.code !== 0) return skip.code === 1 && !skip.stderr.trim();
  const effective = skip.stdout
    .trim()
    .split(/\r?\n/)
    .findLast(
      (line) =>
        line.startsWith(`remote.${remote}.skipdefaultupdate `) ||
        line.startsWith(`remote.${remote}.skipfetchall `),
    );
  return effective === undefined || effective.endsWith(" false");
}

/** What a dry run says of a working clone's update, which it never fetches. */
async function previewClone(
  source: CloneSource,
  dir: string,
  before: string,
  tracking: string,
  ctx: SourceContext,
  out: SourceResult,
) {
  const checkedOut = await gitOut(["symbolic-ref", "HEAD"], dir);
  const [remote, remoteRef, trackingRef] = (
    await gitOut(
      [
        "for-each-ref",
        "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)",
        checkedOut,
      ],
      dir,
    )
  ).split("\0");
  const remoteHead =
    remote && remoteRef
      ? await git(["ls-remote", "--refs", "--", remote, remoteRef], {
          cwd: dir,
          allowFail: true,
          timeoutMs: 30_000,
          keepTerminal: true,
        })
      : undefined;
  const advertised =
    remoteHead?.code === 0
      ? remoteHead.stdout
          .split(/\r?\n/)
          .map((line) => line.split("\t"))
          .find(([, ref]) => ref === remoteRef)?.[0]
      : undefined;
  if (advertised === before && remote && remoteRef?.startsWith("refs/heads/")) {
    const prefix = `refs/remotes/${remote}/`;
    const branch = remoteRef.slice("refs/heads/".length);
    const fetch = await git(["config", "--get-all", `remote.${remote}.fetch`], {
      cwd: dir,
      allowFail: true,
    });
    if (fetch.code === 0 && trackingRef === `${prefix}${branch}`) {
      const refspec = fetch.stdout.trim();
      const mapping = refspec.replace(/^\+/, "");
      if (mapping === `refs/heads/*:${prefix}*` || mapping === `${remoteRef}:${trackingRef}`) {
        const fetchAll = await git(
          ["config", "--type=bool", "--default=false", "--get", "fetch.all"],
          { cwd: dir, allowFail: true },
        );
        if (
          fetchAll.code === 0 &&
          (fetchAll.stdout.trim() === "false" ||
            (fetchAll.stdout.trim() === "true" && (await fetchAllUsesOnlyUpstream(dir, remote)))) &&
          (refspec.startsWith("+") || (await gitOut(["rev-parse", "@{u}"], dir)) === before)
        )
          return;
      }
    }
  }
  const note = advertised
    ? `${source.id}: ${tracking} may update the working clone; the preview uses its current checkout`
    : `${source.id}: cannot verify the upstream of the working clone ${dir}`;
  out.warnings.push(note);
  if (source.update !== "review" || ctx.apply) out.previewLimitation = note;
}

async function updateClone(
  source: CloneSource,
  dir: string,
  before: string,
  ctx: SourceContext,
  out: SourceResult,
  clashes: Clashes,
) {
  if (source.ref && isCommitRef(source.ref)) {
    const branch = await git(["symbolic-ref", "--quiet", "HEAD"], { cwd: dir, allowFail: true });
    if (branch.code !== 0) return updatePinned(source, source.ref, dir, before, ctx, out, clashes);
  }
  const upstream = await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], {
    cwd: dir,
    allowFail: true,
  });
  if (upstream.code !== 0) {
    out.warnings.push(`${source.id}: the checked-out branch has no upstream, so it is not updated`);
    return;
  }
  const tracking = upstream.stdout.trim();
  if (ctx.dryRun) return previewClone(source, dir, before, tracking, ctx, out);
  const fetched = await git(["fetch", "--quiet"], {
    cwd: dir,
    allowFail: true,
    timeoutMs: 300_000,
    keepTerminal: true,
  });
  if (fetched.code !== 0) {
    out.status = "error";
    out.error = `git fetch failed: ${fetched.stderr.trim()}`;
    return;
  }
  const [ahead, behind] = (
    await gitOut(["rev-list", "--left-right", "--count", "HEAD...@{u}"], dir)
  )
    .split(/\s+/)
    .map(Number);
  if (ahead) {
    const lost = await rewrittenAway(dir, tracking);
    if (lost > 0) {
      out.status = "held";
      out.held = {
        reason: `${tracking} was force-pushed and no longer has ${lost} commit${lost === 1 ? "" : "s"} checked out here; it stays at ${before.slice(0, 7)} until you reset or push it`,
        files: [],
      };
      return;
    }
  }
  if (!behind) return;
  const incoming = (await gitOut(["diff", "--name-only", "-z", "HEAD", "@{u}"], dir))
    .split("\0")
    .filter(Boolean);
  if (ahead) {
    out.status = "held";
    out.held = {
      reason: `${ahead} local commit${ahead === 1 ? "" : "s"} not on ${tracking}`,
      files: [],
    };
    return;
  }
  if (source.update === "review" && !ctx.apply) {
    out.status = "review";
    out.pending = [{ skill: "*", reason: "review", files: incoming }];
    return;
  }
  const dirty = await localEdits(dir, clashes);
  const overlap = incoming.filter((file) => dirty.has(file));
  if (overlap.length > 0) {
    out.status = "held";
    out.held = { reason: "local edits touch files that changed upstream", files: overlap };
    return;
  }
  let merged = await git(["merge", "--ff-only", "--quiet", "@{u}"], { cwd: dir, allowFail: true });
  // git refuses to overwrite a file it sees as changed, and it sees a name clash that way.
  if (merged.code !== 0 && incoming.some((file) => clashes.has(file)))
    merged = await moveAroundClashes(
      dir,
      await gitOut(["rev-parse", "@{u}"], dir),
      incoming,
      clashes,
    );
  if (merged.code !== 0) {
    out.status = "held";
    out.held = { reason: merged.stderr.trim() || "git merge --ff-only failed", files: [] };
    return;
  }
  out.status = "updated";
  out.to = await gitOut(["rev-parse", "HEAD"], dir);
  out.changed = [
    ...new Set([
      ...out.changed,
      ...(await gitOut(["diff", "--name-only", "-z", before, out.to], dir))
        .split("\0")
        .filter(Boolean),
    ]),
  ];
}

/** A `/`-separated path as macOS and Windows compare it. */
const pathKey = (path: string) => path.split("/").map(nameKey).join("/");

/** Files with uncommitted changes in a working clone, untracked ones too, but not `clashes`. */
async function localEdits(dir: string, clashes: Clashes): Promise<Set<string>> {
  const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: dir,
  });
  return new Set(parsePorcelain(status.stdout).filter((file) => !clashes.has(file)));
}

/** Tracked files that share one file on macOS and Windows, each mapped to the one kept there. */
type Clashes = ReadonlyMap<string, string>;

/**
 * Warns for the paths of a working clone that Windows can't write (`windowsNames`), as for a git
 * source. Returns the files whose paths differ only in case or Unicode form (skills/Foo/SKILL.md
 * and skills/foo/SKILL.md), when what is on disk is one of their committed versions. macOS and
 * Windows check such paths out into one file, so git sees all but one of them as changed; that is
 * not a local edit, and must not hold the rest of the clone back. Warns once for each clash. With
 * `write`, the shared file is made to hold the path first in byte order, the one the git cache and
 * every other system link.
 */
async function nameClashes(
  places: Places,
  source: CloneSource,
  dir: string,
  warnings: string[],
  write: boolean,
): Promise<Clashes> {
  const entries = (await gitOut(["ls-files", "--stage", "-z"], dir))
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta = "", path = ""] = line.split("\t");
      return { blob: meta.split(" ")[1], path };
    });
  windowsNames(source, refusals(entries.map((entry) => entry.path)), warnings);
  const found = collisions(entries.map((entry) => entry.path));
  for (const { path, kept } of found)
    warnings.push(
      `${source.id}: ${kept} and ${path} differ only in case or Unicode form, so macOS and Windows check them out as one folder; ${places.program} uses ${kept} there, and git's view of the other is not a local edit. Rename one of them upstream`,
    );
  const clashes = new Map<string, string>();
  if (found.length === 0) return clashes;
  const groups = Map.groupBy(entries, (entry) => pathKey(entry.path));
  for (const group of groups.values()) {
    group.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    const [first, second] = group;
    if (!first || !second) continue;
    const blobs = new Set(group.map((entry) => entry.blob));
    let explained = true;
    let keptOnDisk = true;
    for (const entry of group) {
      const file = join(dir, entry.path);
      const onDisk = lstatSync(file, { throwIfNoEntry: false })?.isFile()
        ? await gitOut(["hash-object", "--", entry.path], dir)
        : undefined;
      if (onDisk === undefined || !blobs.has(onDisk)) explained = false;
      if (entry === first && onDisk !== entry.blob) keptOnDisk = false;
    }
    if (!explained) continue;
    for (const entry of group) clashes.set(entry.path, first.path);
    if (write && !keptOnDisk)
      await git(["checkout-index", "--force", "-z", "--stdin"], {
        cwd: dir,
        input: `${first.path}\0`,
      });
  }
  return clashes;
}

/**
 * Moves a working clone to `commit` and writes the `incoming` files, when some of them clash by
 * name: git's own merge and checkout refuse, since they see the clash as a local edit. The caller
 * checked that no other local edit touches an incoming file. The kept path of each clash is
 * written last, so on macOS and Windows the file they share holds it.
 */
async function moveAroundClashes(
  dir: string,
  commit: string,
  incoming: readonly string[],
  clashes: Clashes,
) {
  const reset = await git(["reset", "--quiet", "--mixed", commit], { cwd: dir, allowFail: true });
  if (reset.code !== 0) return reset;
  const tracked = new Set((await gitOut(["ls-files", "-z"], dir)).split("\0").filter(Boolean));
  const trackedKeys = new Set([...tracked].map(pathKey));
  for (const file of incoming)
    // A removed path that shares its file with a tracked one on this disk stays.
    if (!trackedKeys.has(pathKey(file))) {
      rmSync(join(dir, file), { force: true });
      // Like git, leave no folder a removal emptied.
      for (let parent = dirname(file); parent !== "."; parent = dirname(parent))
        try {
          rmdirSync(join(dir, parent));
        } catch {
          break;
        }
    }
  const kept = new Set(incoming.flatMap((file) => clashes.get(file) ?? []));
  const write = [
    ...incoming.filter((file) => tracked.has(file) && !kept.has(file)),
    ...[...kept].filter((file) => tracked.has(file)),
  ];
  return git(["checkout-index", "--force", "-z", "--stdin"], {
    cwd: dir,
    allowFail: true,
    input: write.map((file) => `${file}\0`).join(""),
  });
}

/** Local commits that `tracking` once had and lost: upstream rewrote its history under them. */
async function rewrittenAway(dir: string, tracking: string): Promise<number> {
  const reflog = await git(["reflog", "show", "--format=%H", "-n", "50", tracking, "--"], {
    cwd: dir,
    allowFail: true,
  });
  const previous = reflog.stdout.split("\n").filter(Boolean);
  if (reflog.code !== 0 || previous.length === 0) return 0;
  const local = new Set((await gitOut(["rev-list", "HEAD", "--not", "@{u}"], dir)).split("\n"));
  const dropped = (await gitOut(["rev-list", ...previous, "--not", "@{u}"], dir)).split("\n");
  return dropped.filter((commit) => commit && local.has(commit)).length;
}

export async function syncLocal(
  source: Extract<Source, { kind: "local" }>,
  state: SourceState,
  ctx: SourceContext,
) {
  const out = result(source, "unchanged");
  if (!existsSync(source.local)) {
    out.status = "error";
    out.error = `${source.local} does not exist`;
    return out;
  }
  out.skills = await discoverInPlace(ctx.places, source, source.local, out.warnings);
  // A folder has no commits to compare, so each skill's files are hashed, as the store's are, and
  // the changes go to hooks as paths inside the folder.
  const hashed = out.skills.map((skill) => ({ skill, hashes: hashDir(ctx.places, skill.dir) }));
  const now = new Set(out.skills.map((skill) => skill.name));
  const at = (name: string, path: string | undefined) => filesAt(source, { name, path });
  for (const [name, record] of Object.entries(state.skills))
    if (!now.has(name))
      out.changed.push(
        ...Object.keys(record.hashes).map((file) => `${at(name, record.path)}${file}`),
      );
  for (const { skill, hashes } of hashed) {
    const files = changedFiles(state.skills[skill.name]?.hashes ?? {}, hashes);
    out.changed.push(...files.map((file) => `${at(skill.name, skill.path)}${file}`));
  }
  if (!state.fetchedAt) out.status = "installed";
  else if (out.changed.length > 0) out.status = "updated";
  state.skills = dict(
    hashed.map(({ skill, hashes }) => [
      skill.name,
      { hashes, ...(skill.path === undefined ? {} : { path: skill.path }) },
    ]),
  );
  state.fetchedAt = ctx.now;
  return out;
}

// ---------------------------------------------------------------------------
// Vendored sources: copied into the store, guarded against overwriting local edits.

/** A skill's three folders in its source's store. Throws for a name that is not one plain folder name. */
export function storePaths(storeDir: string, name: string) {
  assertSegment(name);
  return {
    live: join(storeDir, "live", name),
    base: join(storeDir, "base", name),
    upstream: join(storeDir, "upstream", name),
  };
}

/** Whether a path of a source's repository is where its `skills` glob looks, or on the way there. */
function lookedAt(source: Source): (path: string) => boolean {
  const base = source.kind !== "index" && source.skills ? globBase(source.skills) : "";
  return (path) =>
    !base || path === base || path.startsWith(`${base}/`) || base.startsWith(`${path}/`);
}

/**
 * A warning for each path of a git source or working clone that Windows can't write: Windows
 * leaves it out, as git does there, and Linux and macOS keep it, as git does there, so the
 * fleet's Windows machines lack it.
 */
function windowsNames(source: Source, refused: readonly Refusal[], warnings: string[]) {
  const looked = lookedAt(source);
  for (const { path, problem } of refused)
    if (looked(path))
      warnings.push(
        problem === GIT_FOLDER
          ? `${source.id}: left out ${path} on every system: its name ${problem}; rename it upstream`
          : process.platform === "win32"
            ? `${source.id}: left out ${path}: its name ${problem}; rename it upstream`
            : `${source.id}: Windows machines lack ${path}: its name ${problem}; rename it upstream so every machine has it`,
      );
}

/**
 * Whether a source with no skills to discover still has files to reconcile: it gives files, or it
 * gave only files before (linked or pending review) and the manifest has just dropped them, which
 * unlinks them or drops the pending change.
 */
const filesOnly = (source: VendoredSource, state: SourceState) =>
  !!source.files ||
  (Object.keys(state.skills).length === 0 &&
    Object.values(state.files ?? {}).some(
      (kind) => !!kind && Object.keys(kind.items).length + Object.keys(kind.pending).length > 0,
    ));

const gitDiscovery = (source: GitSource) =>
  sha256(JSON.stringify([gitUrl(source.git), source.ref, source.skills]));

async function gitTreePaths(repo: string, commit: string) {
  const tree = await git(
    [`--git-dir=${repo}`, "ls-tree", "-r", "-t", "-z", "--full-tree", commit],
    { allowFail: true },
  );
  if (tree.code !== 0 || tree.truncated) return undefined;
  return new Map(
    tree.stdout
      .split("\0")
      .filter(Boolean)
      .map((entry) => [entry.slice(entry.indexOf("\t") + 1), entry.slice(0, entry.indexOf(" "))]),
  );
}

function ancestorHasMode(tree: ReadonlyMap<string, string>, file: string, mode: string) {
  for (let folder = posix.dirname(file); folder !== "."; folder = posix.dirname(folder)) {
    if (tree.get(folder) === mode) return true;
    if (folder === "/") break;
  }
  return false;
}

function hasInTreeManifest(root: string, file: string) {
  try {
    const real = realpathSync(join(root, file));
    return inside(realpathSync(root), real) && statSync(real).isFile();
  } catch (error) {
    if (isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false;
    throw error;
  }
}

async function noCommittedSkills(
  source: GitSource,
  root: string,
  matches: (path: string) => boolean,
) {
  const handle = await discover(root, source.skills).catch((error: unknown) => {
    if (isDiagnostic(error, "SKILLS_NO_VALID_SKILLS")) return noSkills(root);
    if (isDiagnostic(error, "SKILLS_LOCAL_PATH_NOT_FOUND")) return undefined;
    throw error;
  });
  if (!handle) return true;
  try {
    const found = handle.skills.map((skill) => ({
      name: skill.name,
      path: withBase(source.skills, skill.path),
    }));
    return (
      !found.some(({ path }) => path === undefined || matches(path)) &&
      linkedFolders(source, root, found, []).length === 0
    );
  } finally {
    await handle.dispose();
  }
}

/** Proves empty discovery is an upstream change, not a broken cache or a different source. */
async function allGone(
  source: GitSource,
  state: SourceState,
  { commit, repo }: CachedClone,
  missingBase: boolean,
) {
  if (state.commit === undefined || repo === undefined) return false;
  const installed = Object.values(state.skills);
  if (
    state.gitDiscovery === undefined
      ? installed.length === 0
      : state.gitDiscovery !== gitDiscovery(source)
  )
    return false;
  if (
    state.gitEmpty &&
    commit === state.commit &&
    installed.length === 0 &&
    Object.keys(state.pending).length === 0
  )
    return true;
  const matches = source.skills
    ? globFilter(source.skills, `${source.id}: skills glob`)
    : () => true;
  const tree = await gitTreePaths(repo, commit);
  if (!tree || (missingBase && (!source.skills || tree.has(globBase(source.skills))))) return false;
  const prior = new Map<string, Awaited<ReturnType<typeof gitTreePaths>>>();
  const manifests: string[] = [];
  for (const record of installed) {
    if (record.path === undefined || !matches(record.path)) return false;
    const manifest = posix.join(record.path, "SKILL.md");
    if (tree.has(manifest) || ancestorHasMode(tree, manifest, "160000")) return false;
    manifests.push(manifest);
    if (state.gitDiscovery === undefined) {
      const at = record.commit === undefined ? state.commit : record.commit;
      if (at === null) return false;
      if (!prior.has(at)) prior.set(at, await gitTreePaths(repo, at));
      const earlier = prior.get(at);
      if (!earlier) return false;
      if (
        !earlier.has(manifest) &&
        (!ancestorHasMode(earlier, manifest, "120000") ||
          !(await withGitTree(repo, at, (root) => hasInTreeManifest(root, manifest))))
      )
        return false;
    }
  }
  const hasManifest = [...tree.keys()].some((file) => nameKey(posix.basename(file)) === "skill.md");
  if (!hasManifest) return true;
  return withGitTree(repo, commit, (root) =>
    manifests.some((manifest) => hasInTreeManifest(root, manifest))
      ? false
      : noCommittedSkills(source, root, matches),
  );
}

/** A source with no skills to discover, for one that gives only files. */
const noSkills = (dir: string): SkillSource => ({
  source: { input: dir, type: "local", url: dir },
  skills: [],
  dispose: async () => {},
});

/** Fetches a git source into the cache under `cacheDir`. */
const fetchGitSource = (
  places: Places,
  source: GitSource | CloneSource,
  cacheDir: string,
  signal?: AbortSignal,
) =>
  fetchClone(places, gitUrl(source.git), source.ref, join(cacheDir, "git"), {
    signal,
    // A team manifest's repository is checked again with the config of the fetch itself.
    check:
      source.kind === "git" && source.via !== undefined
        ? (url, cwd) => teamGitProblem(url, cwd, signal)
        : undefined,
  });

const gitSourceKey = (source: GitSource | CloneSource) => cloneKey(gitUrl(source.git), source.ref);

/**
 * Starts up to four fetches at a time. Sources sharing a cache and fetch policy share a promise.
 * Mixed policies and clone previews use the cache only in source order, so none can replace a
 * checkout while another source is still reading it.
 */
export function prefetchGitSources(
  places: Places,
  sources: Source[],
  cacheDir: string,
  dryRun: boolean,
) {
  const byCache = new Map<string, GitSource | null>();
  for (const source of sources) {
    if (source.kind === "clone" && dryRun) byCache.set(gitSourceKey(source), null);
    if (source.kind !== "git") continue;
    const key = gitSourceKey(source);
    const first = byCache.get(key);
    if (first === undefined) byCache.set(key, source);
    else if (
      first &&
      ((first.via === undefined) !== (source.via === undefined) ||
        gitUrl(first.git) !== gitUrl(source.git) ||
        first.ref !== source.ref)
    )
      byCache.set(key, null);
  }

  const fetches = new Map<string, Promise<CachedClone>>();
  const foreground = new Map<string, Promise<CachedClone>>();
  const controller = new AbortController();
  const { signal } = controller;
  const jobs: { run: () => Promise<void>; reject: (reason: unknown) => void }[] = [];
  const active = new Set<Promise<void>>();
  const start = () => {
    while (active.size < 4) {
      const job = jobs.shift();
      if (!job) break;
      const done = job.run().finally(() => {
        active.delete(done);
        start();
      });
      active.add(done);
    }
  };
  const enqueue = (source: GitSource | CloneSource, urgent: boolean) => {
    if (signal.aborted) return Promise.reject<CachedClone>(signal.reason);
    const { promise, resolve, reject } = Promise.withResolvers<CachedClone>();
    promise.catch(() => {});
    const job = {
      run: () => fetchGitSource(places, source, cacheDir, signal).then(resolve, reject),
      reject,
    };
    if (urgent) jobs.unshift(job);
    else jobs.push(job);
    start();
    return promise;
  };
  for (const [key, source] of byCache) {
    if (source) fetches.set(key, enqueue(source, false));
  }
  return {
    fetch: async (source: GitSource | CloneSource) => {
      signal.throwIfAborted();
      const key = gitSourceKey(source);
      const shared = fetches.get(key);
      try {
        return await (shared ?? enqueue(source, true));
      } catch (error) {
        if (signal.aborted || !(error instanceof GitError) || !hasControllingTerminal())
          throw error;
        const retry = (shared && foreground.get(key)) || fetchGitSource(places, source, cacheDir);
        if (shared) foreground.set(key, retry);
        return retry;
      }
    },
    async finish() {
      controller.abort();
      for (const job of jobs.splice(0)) job.reject(signal.reason);
      await Promise.all(active);
    },
  };
}

/** Fetches a vendored source and returns the skills `skills` would install from it. */
async function openVendored(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  warnings: string[],
) {
  switch (source.kind) {
    case "git": {
      const clone = await (ctx.fetchGit?.(source) ??
        fetchGitSource(ctx.places, source, ctx.cacheDir));
      const looked = lookedAt(source);
      for (const { path, kept } of clone.collisions)
        if (looked(path))
          warnings.push(
            `${source.id}: left out ${path}: macOS and Windows keep it in the same folder as ${kept}`,
          );
      windowsNames(source, clone.refused, warnings);
      const { repo } = clone;
      let gitEmpty = false;
      const handle = await discover(clone.dir, source.skills).catch(async (error: unknown) => {
        const empty = isDiagnostic(error, "SKILLS_NO_VALID_SKILLS");
        const missingBase = isDiagnostic(error, "SKILLS_LOCAL_PATH_NOT_FOUND");
        if (
          empty &&
          (filesOnly(source, state) ||
            (source.skills && linkedFolders(source, clone.dir, [], []).length > 0))
        )
          return noSkills(clone.dir);
        if ((empty || missingBase) && (await allGone(source, state, clone, missingBase))) {
          gitEmpty = true;
          return noSkills(clone.dir);
        }
        throw error;
      });
      return {
        handle,
        gitEmpty,
        version: clone.commit,
        glob: source.skills,
        root: clone.dir,
        submodules: clone.submodules,
        earlier: async (path: string, live: string) =>
          repo !== undefined &&
          (
            await Promise.all(
              [...new Set([state.commit, clone.previous])]
                .filter(
                  (commit): commit is string => commit !== undefined && commit !== clone.commit,
                )
                .map((commit) => copyOfCommit(ctx.places, repo, commit, path, live)),
            )
          ).some(Boolean),
      };
    }
    case "npm": {
      const pkg = await fetchNpm(
        ctx.places,
        source.npm,
        source.registry,
        join(ctx.cacheDir, "npm"),
        {
          sendToken: source.sendToken,
          signal: ctx.signal,
          // A registry a team manifest names, and where it sends the tarball, are on another machine.
          ...(source.via !== undefined && source.registry !== undefined
            ? { fetch: guardedFetch(teamUrlProblem) }
            : {}),
        },
      );
      return {
        handle: await discover(pkg.dir, source.skills).catch((error: unknown): SkillSource => {
          if (!filesOnly(source, state) || !isDiagnostic(error, "SKILLS_NO_VALID_SKILLS"))
            throw error;
          return noSkills(pkg.dir);
        }),
        version: pkg.version,
        npmPackageKey: pkg.packageKey,
        glob: source.skills,
        root: pkg.dir,
        submodules: [],
        earlier: async (path: string, live: string) =>
          earlierPackages(dirname(pkg.dir), source.npm, pkg.dir).some((dir) =>
            sameCopy(ctx.places, join(dir, path), live),
          ),
      };
    }
    case "index":
      return {
        handle: await resolveSource(source.index, { config: SKILLS_OPTIONS, signal: ctx.signal }),
        version: state.commit,
        glob: undefined,
        root: undefined,
        submodules: [],
        // `skills` keeps no archive it downloaded, so there is no earlier copy to compare with.
        earlier: async () => false,
      };
    default: {
      const exhaustive: never = source;
      return exhaustive;
    }
  }
}

/** The most one source's skills hold together; see `SKILL_LIMITS` for one skill. */
const SOURCE_LIMITS = { files: 50_000, bytes: 1024 * 1024 * 1024 };

function sourceBudget() {
  return { files: 0, bytes: 0 };
}

/**
 * The folder `skills` should copy the skill `name` from: `dir` itself, or, when `dir` holds links
 * to folders (which `skills` follows, so links that fan out to one another copy one folder
 * thousands of times), a copy beside `staging` that holds each folder once (see `copyResolved`).
 * Undefined, with a warning, for a skill past `SKILL_LIMITS` or the source's `SOURCE_LIMITS`.
 */
function copyableSkill(
  places: Places,
  source: Source,
  name: string,
  dir: string,
  staging: string,
  budget: ReturnType<typeof sourceBudget>,
  warnings: string[],
): string | undefined {
  const skip = (why: string) => {
    warnings.push(`${source.id}: skipped the skill "${name}": ${why}`);
    return undefined;
  };
  const count = (at: string, files: number, bytes: number) => {
    if (budget.files + files > SOURCE_LIMITS.files)
      return skip(`${source.id}'s skills hold more than ${SOURCE_LIMITS.files} files together`);
    if (budget.bytes + bytes > SOURCE_LIMITS.bytes)
      return skip(
        `${source.id}'s skills hold more than ${SOURCE_LIMITS.bytes / 1024 ** 3} GB together`,
      );
    budget.files += files;
    budget.bytes += bytes;
    return at;
  };
  const one = skillBudget();
  let files = 0;
  let bytes = 0;
  let folderLinks = false;
  const walk = (current: string, rel: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      one.depth(childRel);
      if (entry.isDirectory()) walk(path, childRel);
      else if (entry.isSymbolicLink()) {
        let target;
        try {
          target = statSync(path);
        } catch {
          continue;
        }
        if (target.isDirectory()) folderLinks = true;
        // `skills` copies a link to a file as that file, so each link counts as one.
        else if (target.isFile()) {
          one.file(target.size);
          files++;
          bytes += target.size;
        }
      } else if (entry.isFile()) {
        const size = lstatSync(path).size;
        one.file(size);
        files++;
        bytes += size;
      }
    }
  };
  try {
    walk(dir, "");
    if (!folderLinks) return count(dir, files, bytes);
    const copy = join(staging, "fanned-from", name);
    const again = copyResolved(places, dir, copy, dir)
      .filter((link) => link.reason === "again")
      .map((link) => link.path);
    if (again.length > 0)
      warnings.push(
        `${source.id}: ${name}: left out ${again.length} link${again.length === 1 ? "" : "s"} to a folder the skill holds already (${again.slice(0, 3).join(", ")}${again.length > 3 ? ", …" : ""}); each folder is copied once`,
      );
    return count(copy, listFiles(places, copy).length, bytesOf(places, copy));
  } catch (error) {
    if (error instanceof SkillTooLargeError) return skip(error.message);
    throw error;
  }
}

/** Bytes in the files under `dir`, links not followed. */
function bytesOf(places: Places, dir: string): number {
  let total = 0;
  for (const file of listFiles(places, dir)) {
    const stat = lstatSync(join(dir, file));
    if (stat.isFile()) total += stat.size;
  }
  return total;
}

/** The file `skills` leaves out of a copy, and the folders it skips. */
const NOT_COPIED_FILES = new Set(["metadata.json"]);
const NOT_COPIED_DIRS = new Set([".git", "__pycache__", "__pypackages__"]);

/** Whether `skills` leaves the file at the `/`-separated `rel` out of the copy it installs. */
const notCopied = (rel: string) => {
  const parts = rel.split("/");
  return parts.some((part, i) =>
    i < parts.length - 1 ? NOT_COPIED_DIRS.has(part) : NOT_COPIED_FILES.has(part),
  );
};

/** git's blob id of `data`; a copy written out with CRLF line endings is also tried with LF. */
const blobIds = (data: Buffer) => {
  const id = (bytes: Buffer) =>
    createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const ids = [id(data)];
  if (data.includes("\r\n"))
    ids.push(id(Buffer.from(data.toString("latin1").replace(/\r\n/g, "\n"), "latin1")));
  return ids;
};

/**
 * Whether the folder `live` holds exactly the files of `path` at `commit` in the repository
 * `repo`, as `skills` copies them: a copy installed then and never edited.
 */
async function copyOfCommit(
  places: Places,
  repo: string,
  commit: string,
  path: string,
  live: string,
) {
  const listed = await git(
    ["ls-tree", "-r", "-z", "--full-tree", commit, ...(path === "." ? [] : ["--", path])],
    { cwd: repo, allowFail: true },
  );
  if (listed.code !== 0) return false;
  const want = new Map<string, string>();
  for (const line of listed.stdout.split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t");
    const [mode, type, id] = line.slice(0, tab).split(" ");
    const file = line.slice(tab + 1);
    const rel = path === "." ? file : file.slice(path.length + 1);
    if (type !== "blob" || id === undefined || notCopied(rel)) continue;
    // A link is copied as what it resolves to, which the tree does not say.
    if (mode === "120000") return false;
    want.set(rel, id);
  }
  const have = listFiles(places, live);
  if (have.length !== want.size) return false;
  return have.every((rel) => {
    const id = want.get(rel);
    const file = join(live, rel);
    return id !== undefined && lstatSync(file).isFile() && blobIds(readFileSync(file)).includes(id);
  });
}

/** Whether `dir` (a skill folder in an unpacked package) is what `skills` copied into `live`. */
function sameCopy(places: Places, dir: string, live: string) {
  if (!existsSync(dir)) return false;
  const files = Object.entries(hashDir(places, dir)).filter(([rel]) => !notCopied(rel));
  return sameTree(Object.fromEntries(files), hashDir(places, live));
}

/** Other versions of the npm package `spec` that the cache still holds, unpacked. */
function earlierPackages(cache: string, spec: string, current: string): string[] {
  const prefix = `${parseNpmSpec(spec).name.replace("/", "+")}@`;
  let names: string[];
  try {
    names = readdirSync(cache);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith(prefix) && !name.endsWith(".tmp"))
    .map((name) => join(cache, name))
    .filter((dir) => dir !== current);
}

/**
 * The skills a well-known index lists, read directly so skills it rejected or failed to download
 * can be reported, each with the URL its downloads start with: its archive (v0.2) or its folder
 * (v0.1).
 */
async function indexEntries(url: string): Promise<{ name: string; at: string }[] | undefined> {
  const base = url.replace(/\/$/, "");
  for (const path of [".well-known/agent-skills/index.json", ".well-known/skills/index.json"]) {
    try {
      const file = `${base}/${path}`;
      const response = await skillsFetch(file, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) continue;
      const index: unknown = await response.json();
      if (!isRecord(index) || !Array.isArray(index.skills)) continue;
      return index.skills.flatMap((entry: unknown) => {
        if (!isRecord(entry) || typeof entry.name !== "string") return [];
        let at = `${base}/${posix.dirname(path)}/${entry.name}/`;
        try {
          if (typeof entry.url === "string") at = new URL(entry.url, file).toString();
        } catch {
          // An entry url that does not parse leaves the folder address built above.
        }
        return [{ name: entry.name, at }];
      });
    } catch {
      continue;
    }
  }
  return undefined;
}

/** The skills already in the store, used offline and when a fetch fails. */
function keptSkills(state: SourceState, storeDir: string): SkillEntry[] {
  return Object.entries(state.skills)
    .filter(([name]) => existsSync(storePaths(storeDir, name).live))
    .map(([name, copy]) => ({ name, dir: storePaths(storeDir, name).live, path: copy.path }));
}

/** Where a sync stages what it fetched: in the store, so a staged folder is renamed into place. */
const STAGE = /^\.stage-(\d+)$/;

/**
 * Cleans up after a sync that was killed: its staging folder goes, and a folder it was replacing
 * is finished or put back (see `replaceDir`). It runs under the sync lock, so no other sync is
 * using any of them, whoever has the pid in their names now.
 */
function recoverStore(storeDir: string) {
  if (!existsSync(storeDir)) return;
  for (const name of readdirSync(storeDir))
    if (STAGE.test(name)) rmSync(join(storeDir, name), { recursive: true, force: true });
  for (const part of ["live", "base", "upstream", "publishing"])
    recoverReplaced(join(storeDir, part));
}

/**
 * Install records for skills in the store that state.json does not have (it was lost, or a sync
 * was killed before it wrote one): the base the store keeps is what was installed. Returns their
 * names.
 */
function rebuildRecords(places: Places, state: SourceState, storeDir: string): string[] {
  const live = join(storeDir, "live");
  if (!existsSync(live)) return [];
  const rebuilt: string[] = [];
  for (const name of readdirSync(live)) {
    if (state.skills[name] || segmentProblem(name)) continue;
    const base = storePaths(storeDir, name).base;
    if (!existsSync(base)) continue;
    state.skills[name] = {
      hashes: hashDir(places, base),
      ...(state.kind === "git" ? { commit: null } : {}),
    };
    rebuilt.push(name);
  }
  return rebuilt.sort();
}

/**
 * Whether a fetch brought nothing to apply: the same commit or version as last time, the same
 * skills, every one still in the store, and nothing waiting. Then nothing is staged or copied.
 */
function nothingNew(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  { version, npmPackageKey }: { version: string | undefined; npmPackageKey?: string },
  chosen: readonly Found[],
): boolean {
  // A well-known index has no version to compare.
  if (source.kind === "index" || version === undefined) return false;
  if (version !== (source.kind === "npm" ? state.version : state.commit)) return false;
  if (source.kind === "npm" && (!npmPackageKey || npmPackageKey !== state.npmPackageKey))
    return false;
  if (Object.keys(state.pending).length > 0) return false;
  if (chosen.length !== Object.keys(state.skills).length) return false;
  return chosen.every(
    (skill) =>
      state.skills[skill.name]?.path === skill.path &&
      (source.kind !== "git" || !!state.skills[skill.name]?.commit) &&
      existsSync(storePaths(ctx.storeDir, skill.name).live),
  );
}

export async function syncVendored(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
): Promise<SourceResult> {
  if (source.kind !== "index") return fetchVendored(source, state, ctx);
  // `skills` downloads and unpacks an index's archives itself, with no limit on either.
  const refused: string[] = [];
  const mismatched = new Map<string, string>();
  const budget = indexBudget(ctx.places);
  const network = source.via === undefined ? globalThis.fetch : guardedFetch(teamUrlProblem);
  const capped = createCappedFetch(ctx.places, refused, budget, network);
  const checked = digestFetch(capped, mismatched);
  const signal = ctx.signal;
  const out = await withSkillsFetch(
    (input, init) => {
      const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return checked(input, {
        ...init,
        signal:
          signal && requestSignal
            ? AbortSignal.any([signal, requestSignal])
            : (signal ?? requestSignal),
      });
    },
    () => fetchVendored(source, state, ctx, mismatched, refused, budget.skipped),
  );
  out.warnings.push(...refused.map((why) => `${source.id}: refused ${why}`));
  return out;
}

/** An index file of a well-known source, at either path `skills` reads. */
const INDEX_FILE = /\/\.well-known\/(?:agent-skills|skills)\/index\.json$/;

/**
 * The copy limits for an index source's downloads, which `skills` makes itself: `SKILL_LIMITS` for
 * each skill and `SOURCE_LIMITS` for all of them. A legacy index lists each skill's files, so a
 * skill that lists too many or too deep is refused before any is fetched; an archive is measured
 * unpacked. A refused skill's name goes into `skipped`, with why.
 */
function indexBudget(places: Places): FetchBudget & { skipped: Map<string, string> } {
  const skipped = new Map<string, string>();
  /** Archive URLs, and the folder URLs a legacy index's files sit under, to skill names. */
  const archives = new Map<string, string>();
  const folders = new Map<string, string>();
  const total = { files: 0, bytes: 0 };
  const bytes = new Map<string, number>();
  const skillOf = (url: string) => {
    const archive = archives.get(url);
    if (archive !== undefined) return archive;
    for (const [folder, name] of folders) if (url.startsWith(folder)) return name;
    return undefined;
  };
  const skip = (name: string, why: string) => {
    if (!skipped.has(name)) skipped.set(name, why);
    return `was refused: ${why}`;
  };
  /** Counts `files` and `size` toward the skill `name` and the source. */
  const count = (name: string, files: number, size: number) => {
    const held = (bytes.get(name) ?? 0) + size;
    bytes.set(name, held);
    total.files += files;
    total.bytes += size;
    if (held > SKILL_LIMITS.bytes) return `it holds more than ${SKILL_LIMITS.bytes / 1024 ** 2} MB`;
    if (total.files > SOURCE_LIMITS.files)
      return `the source's skills hold more than ${SOURCE_LIMITS.files} files together`;
    if (total.bytes > SOURCE_LIMITS.bytes)
      return `the source's skills hold more than ${SOURCE_LIMITS.bytes / 1024 ** 3} GB together`;
    return undefined;
  };
  const tooDeep = (path: string) => path.split("/").length > SKILL_LIMITS.depth;
  const learn = (url: string, body: Uint8Array) => {
    let index: unknown;
    try {
      index = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return;
    }
    if (!isRecord(index) || !Array.isArray(index.skills)) return;
    for (const entry of index.skills) {
      if (!isRecord(entry) || typeof entry.name !== "string") continue;
      const name = entry.name;
      if (typeof entry.url === "string")
        try {
          archives.set(new URL(entry.url, url).toString(), name);
        } catch {
          // A url that does not parse is never downloaded, so no archive is checked against it.
        }
      if (!Array.isArray(entry.files)) continue;
      folders.set(new URL(`${encodeURIComponent(name)}/`, url).toString(), name);
      folders.set(new URL(`${name}/`, url).toString(), name);
      const files = entry.files.filter((file): file is string => typeof file === "string");
      if (files.length > SKILL_LIMITS.files)
        skip(name, `it lists more than ${SKILL_LIMITS.files} files`);
      const deep = files.find(tooDeep);
      if (deep) skip(name, `it nests folders more than ${SKILL_LIMITS.depth} deep (${deep})`);
    }
  };
  return {
    skipped,
    before(url) {
      const name = skillOf(url);
      if (name === undefined) return undefined;
      const why = skipped.get(name);
      return why === undefined ? undefined : `was refused: ${why}`;
    },
    after(url, body, unpacked) {
      if (INDEX_FILE.test(urlPath(url))) {
        learn(url, body);
        return undefined;
      }
      const name = skillOf(url);
      if (name === undefined) return undefined;
      const refused = skipped.get(name);
      if (refused !== undefined) return `was refused: ${refused}`;
      if (!archives.has(url)) {
        const over = count(name, 1, body.byteLength);
        return over === undefined ? undefined : skip(name, over);
      }
      let files = 0;
      let size = 0;
      try {
        for (const entry of archiveFiles(places, url, body, unpacked)) {
          if (tooDeep(entry.name.replace(/^\.\//, "")))
            return skip(
              name,
              `it nests folders more than ${SKILL_LIMITS.depth} deep (${entry.name})`,
            );
          files++;
          size += entry.size;
        }
      } catch (error) {
        return skip(name, message(error));
      }
      if (files > SKILL_LIMITS.files)
        return skip(name, `it holds more than ${SKILL_LIMITS.files} files`);
      const over = count(name, files, size);
      return over === undefined ? undefined : skip(name, over);
    },
  };
}

/** The path of a URL, or "" for one that does not parse, as a download of it fails anyway. */
function urlPath(url: string) {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

/**
 * The files a download an index lists unpacks to, as `skills` reads it: a gzipped tar, a tar, a zip
 * (by its central directory, whose sizes `skills` holds each file to), or else one file, such as the
 * SKILL.md of a `skill-md` entry.
 */
function* archiveFiles(
  places: Places,
  url: string,
  body: Uint8Array,
  unpacked: Buffer | undefined,
): Generator<{ name: string; size: number }> {
  const ustar = body.length >= 262 && new TextDecoder().decode(body.subarray(257, 262)) === "ustar";
  if (unpacked || ustar) {
    yield* tarFileSizes(places, unpacked ?? body);
    return;
  }
  const path = urlPath(url);
  if ((body[0] === 0x50 && body[1] === 0x4b) || path.toLowerCase().endsWith(".zip")) {
    for (const entry of zipEntries(places, body)) if (!entry.directory) yield entry;
    return;
  }
  yield { name: posix.basename(path) || "SKILL.md", size: body.byteLength };
}

/**
 * Looks for local edits of the copies in a store, and what each waiting update changes. A copy
 * published by a sync killed before it saved state.json is an update, not an edit.
 */
function lookForEdits(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
) {
  for (const [name, copy] of Object.entries(state.skills)) {
    const { live, base } = storePaths(ctx.storeDir, name);
    const publishing = join(ctx.storeDir, "publishing", name);
    if (!existsSync(live)) continue;
    const now = hashDir(ctx.places, live);
    const files = changedFiles(copy.hashes, now);
    const published = existsSync(publishing) && sameTree(hashDir(ctx.places, publishing), now);
    if (existsSync(publishing) && !ctx.dryRun) {
      if (published) replaceDir(ctx.places, publishing, base);
      rmSync(publishing, { recursive: true, force: true });
    }
    const receipts = publicationPaths(ctx.storeDir, name);
    if (files.length === 0) {
      if (!ctx.dryRun) rmSync(receipts, { recursive: true, force: true });
      continue;
    }
    // If the witness was already retired, the matching base still proves publication until the
    // source checkpoint saves the new hashes together with its change notifications.
    if (published || (existsSync(base) && sameTree(hashDir(ctx.places, base), now))) {
      const pathsByTree = readJsonOrNothing(join(receipts, "paths.json"));
      const receipt = isRecord(pathsByTree) ? pathsByTree[treeKey(now)] : undefined;
      const path = isRecord(receipt) ? receipt.path : receipt;
      copy.path = typeof path === "string" ? path : path === null ? undefined : copy.path;
      if (source.kind === "git")
        copy.commit =
          typeof path === "string" && isRecord(receipt) && typeof receipt.commit === "string"
            ? receipt.commit
            : null;
      reportVendoredUpdate(source, out, { name, path: copy.path }, files);
      copy.hashes = now;
      continue;
    }
    out.edited.push({ skill: name, files });
  }
  for (const [skill, pending] of Object.entries(state.pending)) {
    const { base, upstream } = storePaths(ctx.storeDir, skill);
    out.pending.push({
      skill,
      reason: pending.reason,
      files: existsSync(upstream)
        ? includeModeChanges(
            ctx.places,
            changedFiles(state.skills[skill]?.hashes ?? {}, hashDir(ctx.places, upstream)),
            base,
            upstream,
          )
        : [],
    });
  }
}

/**
 * Checks every archive an index lists against the digest the index gives,
 * before `skills` sees it. `skills` gives up on the whole index at the first mismatch; here a
 * mismatched archive reads as a failed download instead, which drops only its skill, and its name
 * goes into `mismatched` with the digest received.
 */
function digestFetch(original: typeof fetch, mismatched: Map<string, string>): typeof fetch {
  const expected = new Map<string, { name: string; digest: string }>();
  return async (input, init) => {
    const response = await original(input, init);
    const url = input instanceof Request ? input.url : String(input);
    const path = urlPath(url);
    const listed = expected.get(url);
    if (!response.ok || (!listed && !INDEX_FILE.test(path))) return response;
    const body = new Uint8Array(await response.arrayBuffer());
    if (listed) {
      const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
      if (digest !== listed.digest) {
        mismatched.set(listed.name, digest);
        return new Response(null, { status: 502, statusText: "digest mismatch" });
      }
    } else
      try {
        const index: unknown = JSON.parse(new TextDecoder().decode(body));
        const skills = isRecord(index) && Array.isArray(index.skills) ? index.skills : [];
        for (const entry of skills)
          if (
            isRecord(entry) &&
            typeof entry.name === "string" &&
            typeof entry.url === "string" &&
            typeof entry.digest === "string"
          )
            expected.set(new URL(entry.url, url).toString(), {
              name: entry.name,
              digest: entry.digest,
            });
      } catch {
        // An index that is not JSON, or lists a url that does not parse, is left for `skills` to reject.
      }
    const copy = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    Object.defineProperty(copy, "url", { value: response.url });
    return copy;
  };
}

const mismatchText = (name: string, digest: string) =>
  `the archive of "${name}" does not match the digest the index gives (received ${digest})`;

const publicationPaths = (storeDir: string, name: string) =>
  join(storeDir, "publication-paths", name);

const treeKey = (hashes: Hashes) =>
  sha256(
    JSON.stringify(
      Object.keys(hashes)
        .sort()
        .map((file) => [file, hashes[file]]),
    ),
  );

export function pendingGitBase(pending: PendingUpdate | undefined, hashes: Hashes) {
  if (pending?.commit && pending.path !== undefined && pending.tree === treeKey(hashes))
    return { path: pending.path, commit: pending.commit };
}

/** What a fetch of a vendored source builds up between opening it and applying it. */
interface FetchRun {
  /** Skills upstream still has whose download was refused: their copy stays as it is. */
  heldBack: Set<string>;
  /** Skills `skills` failed to install, with why. */
  installFailures: Map<string, string>;
  /** Each skill and the folder it was copied into. */
  staged: Map<string, string>;
}

type Opened = Awaited<ReturnType<typeof openVendored>>;

function foundSkills(
  source: VendoredSource,
  ctx: SourceContext,
  opened: Opened,
  out: SourceResult,
) {
  const escaping = opened.root
    ? escapingSkills(
        source,
        opened.handle,
        join(opened.root, globBase(opened.glob ?? "")),
        opened.root,
        out.warnings,
      )
    : new Set<string>();
  const found: Found[] = opened.handle.skills
    .filter((skill) => !escaping.has(skill.name))
    .map((skill) => ({
      name: skill.name,
      path: withBase(opened.glob, skill.path),
    }));
  const linked = opened.root ? linkedFolders(source, opened.root, found, out.warnings) : [];
  found.push(...linked);
  if (opened.root)
    unfetchedSubmodules(ctx.places, source, opened.root, found, opened.submodules, out.warnings);
  const chosen = select(source, plainNames(source, found, out.warnings), out.warnings);
  return { chosen, linked };
}

function holdMismatched(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  run: FetchRun,
  mismatched: ReadonlyMap<string, string>,
) {
  // A mismatched archive (a deploy in flight serving an old one) holds back only its skill.
  for (const [name, digest] of mismatched) {
    const kept =
      state.skills[name] !== undefined &&
      existsSync(storePaths(ctx.storeDir, name).live) &&
      select(source, [{ name }], []).length > 0;
    if (kept) run.heldBack.add(name);
    out.warnings.push(
      `${source.id}: ${mismatchText(name, digest)}, so ${kept ? "it keeps its last good copy" : "it is not installed"}; the index's other skills update as usual`,
    );
  }
}

async function stageSkills(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  run: FetchRun,
  opened: Opened,
  staging: string,
  chosen: readonly Found[],
  linked: readonly LinkedFolder[],
) {
  const { root } = opened;
  const install = async (handle: SkillSource, names: string[], cwd: string) => {
    const installed = await installSkills(handle, {
      cwd,
      scope: "project",
      agents: ["universal"],
      mode: "copy",
      lockfile: false,
      telemetry: false,
      signal: ctx.signal,
      skills: names,
    });
    for (const failure of installed.failed) {
      run.installFailures.set(failure.skill, failure.message);
      out.warnings.push(`${source.id}: ${failure.skill}: ${failure.message}`);
    }
    return installed.installed;
  };
  // Each skill's folder is measured before `skills` copies it, which follows folder links.
  const budget = sourceBudget();
  const retainRefused = (name: string) => {
    if (!state.skills[name] || !existsSync(storePaths(ctx.storeDir, name).live)) return;
    run.heldBack.add(name);
    out.warnings.push(`${source.id}: ${name} keeps its last good copy`);
  };
  const fanned: { skill: Found; dir: string }[] = [];
  const fromHandle = chosen.filter((skill) => {
    if (linked.some((link) => link === skill)) return false;
    if (!opened.root || skill.path === undefined) return true;
    const dir = copyableSkill(
      ctx.places,
      source,
      skill.name,
      join(opened.root, skill.path),
      staging,
      budget,
      out.warnings,
    );
    if (dir === join(opened.root, skill.path)) return true;
    if (dir) fanned.push({ skill, dir });
    else retainRefused(skill.name);
    return false;
  });
  if (fromHandle.length > 0)
    for (const target of await install(
      opened.handle,
      fromHandle.map((skill) => skill.name),
      staging,
    ))
      run.staged.set(target.skill, target.path);
  for (const [i, { skill, dir }] of fanned.entries()) {
    const handle = await discover(dir, undefined, [], true);
    try {
      for (const target of await install(handle, [skill.name], join(staging, `fanned-${i}`)))
        run.staged.set(skill.name, target.path);
    } finally {
      await handle.dispose();
    }
  }
  if (root)
    for (const [i, link] of linked.entries()) {
      if (!chosen.includes(link)) continue;
      const dir = copyableSkill(
        ctx.places,
        source,
        link.name,
        link.real,
        staging,
        budget,
        out.warnings,
      );
      if (!dir) {
        retainRefused(link.name);
        continue;
      }
      // Each from its own folder, which `skills` reads as a source of one skill.
      const handle =
        dir === link.real
          ? await discover(link.real, undefined, [], false, opened.root)
          : await discover(dir, undefined, [], true);
      try {
        const name = handle.skills[0]?.name;
        const escaped = escapingSkills(source, handle, link.real, root, out.warnings);
        if (handle.skills.length !== 1 || name !== link.name || escaped.size > 0) {
          out.warnings.push(
            `${source.id}: skipped the skill "${link.name}" that ${link.path} links to: its SKILL.md names ${name ?? "no skill"}`,
          );
          continue;
        }
        for (const target of await install(handle, [name], join(staging, `link-${i}`)))
          run.staged.set(link.name, target.path);
      } finally {
        await handle.dispose();
      }
    }
}

async function earlierCopies(
  ctx: SourceContext,
  state: SourceState,
  opened: Opened,
  chosen: readonly Found[],
  staged: ReadonlyMap<string, string>,
) {
  // A copy with no install record and no base (state.json and store/base lost) that differs
  // from upstream is an earlier upstream version when it matches one, and no edit.
  const earlier = new Map<string, Hashes>();
  const recorded = new Set(Object.keys(state.skills).map(nameKey));
  for (const skill of chosen) {
    const from = staged.get(skill.name);
    const live = storePaths(ctx.storeDir, skill.name).live;
    if (!from || recorded.has(nameKey(skill.name)) || skill.path === undefined || !existsSync(live))
      continue;
    const seen = hashDir(ctx.places, live);
    if (sameTree(hashDir(ctx.places, from), seen)) continue;
    if (await opened.earlier(skill.path, live)) earlier.set(skill.name, seen);
  }
  return earlier;
}

function rememberGitDiscovery(source: VendoredSource, state: SourceState, opened: Opened) {
  if (source.kind !== "git") return;
  state.gitDiscovery = gitDiscovery(source);
  if (opened.gitEmpty) state.gitEmpty = true;
  else delete state.gitEmpty;
}

async function fetchVendored(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  /** Index skills whose archive did not match its digest, with the digest received. */
  mismatched: ReadonlyMap<string, string> = new Map(),
  /** Index downloads that were stopped, as `<url>: <why>`. */
  refused: readonly string[] = [],
  /** Index skills refused for the copy limits, with why. */
  skipped: ReadonlyMap<string, string> = new Map(),
): Promise<SourceResult> {
  const out = result(source, "unchanged");
  out.from = state.commit ?? state.version;
  // A name recorded before names were checked cannot be touched safely, so it is forgotten.
  for (const name of new Set([...Object.keys(state.skills), ...Object.keys(state.pending)]))
    if (segmentProblem(name)) {
      delete state.skills[name];
      delete state.pending[name];
      out.warnings.push(
        `${source.id}: forgot the skill "${name}": its name ${segmentProblem(name)}`,
      );
    }
  if (!ctx.dryRun) recoverStore(ctx.storeDir);
  const rebuilt = rebuildRecords(ctx.places, state, ctx.storeDir);
  if (rebuilt.length > 0)
    out.warnings.push(
      `${source.id}: state.json had no install record of ${rebuilt.join(", ")}, so ${ctx.places.program} rebuilt it from the copy it kept in the store`,
    );
  const firstRun = state.commit === undefined && Object.keys(state.skills).length === 0;
  // Local edits are checked on every run, online or not.
  lookForEdits(source, state, ctx, out);
  if (ctx.offline) {
    out.status = "offline";
    out.skills = keptSkills(state, ctx.storeDir);
    vendoredFiles(source, state, ctx, out);
    if (!state.fetchedAt && out.skills.length === 0 && out.files.length === 0)
      neverFetched(out, ctx, "nothing is cached");
    return out;
  }
  let opened: Opened;
  try {
    opened = await openVendored(source, state, ctx, out.warnings);
  } catch (error) {
    ctx.signal?.throwIfAborted();
    out.status = "error";
    // Every archive was refused, for its digest or the copy limits, which leaves `skills` with
    // nothing to read, and it says only that a download failed.
    const refusals = [
      ...[...mismatched].map(([name, digest]) => mismatchText(name, digest)),
      ...[...skipped].map(([name, why]) => `skipped the skill "${name}": ${why}`),
    ];
    out.error = refusals.length > 0 ? refusals.join("; ") : message(error);
    out.skills = keptSkills(state, ctx.storeDir);
    vendoredFiles(source, state, ctx, out);
    if (out.skills.length > 0 || out.files.length > 0)
      out.warnings.push(
        `${source.id}: kept the last good copy (${state.fetchedAt ?? "unknown date"})`,
      );
    return out;
  }
  let staging: string | undefined;
  const run: FetchRun = {
    heldBack: new Set(),
    installFailures: new Map(),
    staged: new Map(),
  };
  try {
    ctx.signal?.throwIfAborted();
    const { chosen, linked } = foundSkills(source, ctx, opened, out);
    const listed = source.kind === "index" ? await indexEntries(source.index) : undefined;
    ctx.signal?.throwIfAborted();
    holdMismatched(source, state, ctx, out, run, mismatched);
    if (nothingNew(source, state, ctx, opened, chosen)) {
      out.skills = chosen.map((skill) => ({
        name: skill.name,
        dir: storePaths(ctx.storeDir, skill.name).live,
        path: skill.path,
      }));
      if (opened.root) vendoredFiles(source, state, ctx, out, opened.root, opened.version);
      state.fetchedAt = ctx.now;
      rememberGitDiscovery(source, state, opened);
      out.to = opened.version;
      return out;
    }
    // In the store, on its file system, so what is staged is renamed into place, not copied.
    if (ctx.dryRun) staging = mkdtempSync(join(tmpdir(), `${ctx.places.program}-stage-`));
    else {
      staging = join(ctx.storeDir, `.stage-${process.pid}`);
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(staging, { recursive: true });
    }
    await stageSkills(source, state, ctx, out, run, opened, staging, chosen, linked);
    if (source.kind === "index")
      heldBackFromIndex(source, state, ctx, out, {
        listed,
        staged: run.staged,
        mismatched,
        refused,
        skipped,
        installFailures: run.installFailures,
        heldBack: run.heldBack,
      });
    countCopies(
      [...run.staged.values()].reduce((sum, dir) => sum + listFiles(ctx.places, dir).length, 0),
    );
    if (opened.root) linkedSkillMds(source, opened.root, chosen, run.staged, out.warnings);
    const earlier = await earlierCopies(ctx, state, opened, chosen, run.staged);
    ctx.signal?.throwIfAborted();
    carryRenames(state, ctx, out, chosen, run.staged);
    applyVendored(source, state, ctx, out, chosen, run.staged, {
      rebuilt,
      firstRun,
      earlier,
      heldBack: run.heldBack,
      commit: source.kind === "git" ? opened.version : undefined,
    });
    if (opened.root) vendoredFiles(source, state, ctx, out, opened.root, opened.version);
    state.fetchedAt = ctx.now;
    if (source.kind === "npm") {
      state.version = opened.version;
      state.npmPackageKey = opened.npmPackageKey;
    } else state.commit = opened.version;
    rememberGitDiscovery(source, state, opened);
    out.to = opened.version;
  } catch (error) {
    ctx.signal?.throwIfAborted();
    out.status = "error";
    out.error = message(error);
    out.skills = keptSkills(state, ctx.storeDir);
    out.files = [];
    vendoredFiles(source, state, ctx, out);
  } finally {
    await opened.handle.dispose();
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
  return out;
}

/**
 * A skill the index still lists that did not come through, because its download stalled or failed
 * or `skills` refused its archive, is no deletion: its last good copy stays, in `heldBack`, and a
 * failed download is an error naming it. When the index could not be read again to tell, every
 * skill that did not come through stays.
 */
function heldBackFromIndex(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  {
    listed,
    staged,
    mismatched,
    refused,
    skipped,
    installFailures,
    heldBack,
  }: {
    listed: { name: string; at: string }[] | undefined;
    staged: ReadonlyMap<string, string>;
    mismatched: ReadonlyMap<string, string>;
    refused: readonly string[];
    skipped: ReadonlyMap<string, string>;
    installFailures: ReadonlyMap<string, string>;
    heldBack: Set<string>;
  },
) {
  const keep = (name: string) => {
    const kept =
      state.skills[name] !== undefined && existsSync(storePaths(ctx.storeDir, name).live);
    if (kept) heldBack.add(name);
    return kept ? "it keeps its last good copy" : "it is not installed";
  };
  if (!listed) {
    const lost = Object.keys(state.skills).filter(
      (name) => !staged.has(name) && !mismatched.has(name),
    );
    for (const name of lost) keep(name);
    if (lost.length > 0)
      out.warnings.push(
        `${source.id}: the index could not be read again to tell whether it still lists ${lost.join(", ")}, so they keep their last good copies`,
      );
    return;
  }
  const errors: string[] = [];
  for (const { name, at } of listed) {
    if (staged.has(name) || mismatched.has(name) || select(source, [{ name }], []).length === 0)
      continue;
    const refusal = refused.find((why) => why.startsWith(at));
    const failure = installFailures.get(name);
    const tooLarge = skipped.get(name);
    if (tooLarge !== undefined)
      out.warnings.push(`${source.id}: skipped the skill "${name}": ${tooLarge}, so ${keep(name)}`);
    else if (refusal) errors.push(`"${name}" did not download (${refusal}), so ${keep(name)}`);
    else if (failure) errors.push(`"${name}" did not install (${failure}), so ${keep(name)}`);
    else
      out.warnings.push(
        `${source.id}: rejected "${name}": its archive is invalid or unsafe, so ${keep(name)}`,
      );
  }
  if (errors.length > 0) out.error = [out.error, ...errors].filter(Boolean).join("; ");
}

/**
 * Stores a SKILL.md that is a link as the file it points to, since Codex and Cursor skip a skill
 * whose SKILL.md is a link. `skills` copies a link that stays in the skill's folder as its file and
 * drops one that leaves it, leaving a skill without SKILL.md. A link to a file elsewhere in the
 * source is copied here; a skill whose SKILL.md leaves the source is dropped, with a warning.
 */
function linkedSkillMds(
  source: VendoredSource,
  root: string,
  chosen: readonly Found[],
  staged: Map<string, string>,
  warnings: string[],
) {
  const realRoot = realpathSync(root);
  for (const skill of chosen) {
    const dir = staged.get(skill.name);
    if (!dir || skill.path === undefined) continue;
    const file = join(root, skill.path, "SKILL.md");
    if (!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    let real: string | undefined;
    try {
      real = realpathSync(file);
    } catch {
      // A link to nothing leaves `real` unset, and the warning below says so.
    }
    if (real && inside(realRoot, real) && statSync(real).isFile()) {
      rmSync(join(dir, "SKILL.md"), { force: true });
      copyFileSync(real, join(dir, "SKILL.md"));
    } else {
      staged.delete(skill.name);
      warnings.push(
        `${source.id}: skipped the skill "${skill.name}": its SKILL.md links to ${real ? "a file outside the source" : "nothing"}`,
      );
    }
  }
}

/**
 * A skill whose name changed upstream only in case or Unicode form (alpha to Alpha) is the same
 * skill: its install record, a pending update, local edits and its store folders move to the new
 * name. macOS and Windows keep both names in one folder, so it is renamed through a third name.
 */
function carryRenames(
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  chosen: readonly Found[],
  staged: ReadonlyMap<string, string>,
) {
  const upstream = chosen.filter((skill) => staged.has(skill.name));
  const now = new Set(upstream.map((skill) => skill.name));
  for (const skill of upstream) {
    if (state.skills[skill.name]) continue;
    const prior = Object.entries(state.skills).find(
      ([name]) => !now.has(name) && nameKey(name) === nameKey(skill.name),
    );
    if (prior === undefined) continue;
    const [old, record] = prior;
    if (!ctx.dryRun) {
      const from = storePaths(ctx.storeDir, old);
      const to = storePaths(ctx.storeDir, skill.name);
      for (const kind of ["live", "base", "upstream"] as const)
        if (!renameFolder(from[kind], to[kind]) && existsSync(from[kind])) {
          // A folder under the new name with no record of its own is left over: the record wins.
          rmSync(to[kind], { recursive: true, force: true });
          renameFolder(from[kind], to[kind]);
        }
    }
    state.skills[skill.name] = record;
    delete state.skills[old];
    if (state.pending[old]) {
      state.pending[skill.name] = state.pending[old];
      delete state.pending[old];
    }
    for (const entry of [...out.edited, ...out.pending])
      if (entry.skill === old) entry.skill = skill.name;
  }
}

/** The folder of a skill's files in what `changed` lists. */
const filesAt = (source: Source, skill: Found) =>
  source.kind === "index" || skill.path === undefined
    ? `${skill.name}/`
    : skill.path === "."
      ? ""
      : `${skill.path}/`;

function reportVendoredUpdate(source: Source, out: SourceResult, skill: Found, files: string[]) {
  if (!out.updated.includes(skill.name)) out.updated.push(skill.name);
  out.changed.push(...files.map((file) => `${filesAt(source, skill)}${file}`));
}

const includeModeChanges = (places: Places, files: string[], base: string, incoming: string) =>
  [
    ...new Set([
      ...files,
      ...changedModes(executables(places, base), executables(places, incoming)),
    ]),
  ].sort();

/** What an apply of a vendored source's update decides on the way, and the mode it runs in. */
interface ApplyRun {
  write: boolean;
  /** Updates wait for approval instead of being applied. */
  review: boolean;
  commit: string | undefined;
  /** Skills with local edits, with the files. */
  edited: Map<string, string[]>;
  /** Updates held back, by skill. */
  pending: Map<string, SourceResult["pending"][number]>;
}

const installedRecord = (
  source: VendoredSource,
  run: ApplyRun,
  hashes: Hashes,
  path: string | undefined,
) => ({
  hashes,
  path,
  ...(source.kind === "git" ? { commit: run.commit ?? null } : {}),
});

function holdVendored(
  state: SourceState,
  ctx: SourceContext,
  run: ApplyRun,
  name: string,
  from: string | undefined,
  reason: "review" | "edited",
  files: string[],
  path?: string,
) {
  const paths = storePaths(ctx.storeDir, name);
  const incoming = from ? hashDir(ctx.places, from) : {};
  const hasUpstream = existsSync(paths.upstream);
  const upstreamChanged = from
    ? !hasUpstream ||
      includeModeChanges(
        ctx.places,
        changedFiles(hashDir(ctx.places, paths.upstream), incoming),
        paths.upstream,
        from,
      ).length > 0
    : hasUpstream;
  if (run.write && upstreamChanged) {
    if (from) replaceDir(ctx.places, from, paths.upstream);
    else rmSync(paths.upstream, { recursive: true, force: true });
  }
  const since = upstreamChanged ? ctx.now : (state.pending[name]?.since ?? ctx.now);
  if (run.write)
    state.pending[name] = {
      reason,
      since,
      ...(from && run.commit ? { path, commit: run.commit, tree: treeKey(incoming) } : {}),
    };
  run.pending.set(name, { skill: name, reason, files });
}

// The base first: a kill between the two leaves a copy that matches its record or the update.
function installFromStage(ctx: SourceContext, from: string, paths: ReturnType<typeof storePaths>) {
  replaceDir(ctx.places, from, paths.base);
  replaceDir(ctx.places, from, paths.live, { move: true });
}

function applyVendoredSkill(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  run: ApplyRun,
  skill: Found,
  from: string,
  {
    rebuilt,
    firstRun,
    earlier,
  }: {
    rebuilt: readonly string[];
    firstRun: boolean;
    earlier: ReadonlyMap<string, Hashes>;
  },
) {
  const paths = storePaths(ctx.storeDir, skill.name);
  const incoming = hashDir(ctx.places, from);
  const record = state.skills[skill.name];
  if (!record && existsSync(paths.live)) {
    // A copy without an install record (state.json was lost): upstream becomes its base, and a
    // copy that differs from it counts as edited, so it is never overwritten.
    const seen = earlier.get(skill.name);
    // An earlier upstream copy is updated like any other, unless an edit came since.
    const files =
      seen && (!run.write || replaceUnchanged(ctx.places, from, paths.live, seen).length === 0)
        ? []
        : changedFiles(incoming, hashDir(ctx.places, paths.live));
    if (run.write) {
      replaceDir(ctx.places, from, paths.base);
      state.skills[skill.name] = installedRecord(source, run, incoming, skill.path);
    }
    out.skills.push({ name: skill.name, dir: paths.live, path: skill.path });
    // New to the records (a killed sync may have copied it), so hooks hear about it again.
    out.added.push(skill.name);
    out.changed.push(...Object.keys(incoming).map((file) => `${filesAt(source, skill)}${file}`));
    if (files.length > 0) {
      out.edited.push({ skill: skill.name, files });
      out.warnings.push(
        `${source.id}: ${skill.name} has no install record and differs from upstream, so it is kept as a local edit; see \`${ctx.places.program} diff ${skill.name}\``,
      );
    }
    return;
  }
  if ((!record || !existsSync(paths.live)) && run.review && !firstRun) {
    holdVendored(state, ctx, run, skill.name, from, "review", Object.keys(incoming), skill.path);
    return;
  }
  out.skills.push({ name: skill.name, dir: paths.live, path: skill.path });
  if (!record || !existsSync(paths.live)) {
    if (run.write) {
      installFromStage(ctx, from, paths);
      state.skills[skill.name] = installedRecord(source, run, incoming, skill.path);
    }
    out.added.push(skill.name);
    out.changed.push(...Object.keys(incoming).map((file) => `${filesAt(source, skill)}${file}`));
    return;
  }
  const contents = changedFiles(record.hashes, incoming);
  const files = existsSync(paths.base)
    ? includeModeChanges(ctx.places, contents, paths.base, from)
    : contents;
  if (contents.length === 0) {
    if (files.length > 0) {
      if (run.review) {
        holdVendored(state, ctx, run, skill.name, from, "review", files, skill.path);
        return;
      }
      if (run.write) {
        for (const file of files) copyExecuteBits(from, paths.live, file);
        for (const file of files) copyExecuteBits(from, paths.base, file);
      }
      reportVendoredUpdate(source, out, skill, files);
    }
    if (run.write) rmSync(paths.upstream, { recursive: true, force: true });
    delete state.pending[skill.name];
    if (run.write) state.skills[skill.name] = installedRecord(source, run, incoming, skill.path);
    if (rebuilt.includes(skill.name)) {
      // New to the records (a killed sync may have copied it), so hooks hear about it again.
      out.added.push(skill.name);
      out.changed.push(...Object.keys(incoming).map((file) => `${filesAt(source, skill)}${file}`));
    }
    return;
  }
  if (run.edited.has(skill.name) && sameTree(hashDir(ctx.places, paths.live), incoming)) {
    // The copy is already this update: a sync killed after it replaced the copy and before it
    // saved state.json. It is no edit; the record and the base catch up.
    if (run.write) {
      replaceDir(ctx.places, from, paths.base);
      rmSync(paths.upstream, { recursive: true, force: true });
      state.skills[skill.name] = installedRecord(source, run, incoming, skill.path);
      delete state.pending[skill.name];
    }
    run.edited.delete(skill.name);
    out.edited = out.edited.filter((entry) => entry.skill !== skill.name);
    reportVendoredUpdate(source, out, skill, files);
    return;
  }
  const editedFiles = run.edited.get(skill.name);
  if (run.review || editedFiles) {
    holdVendored(
      state,
      ctx,
      run,
      skill.name,
      from,
      editedFiles ? "edited" : "review",
      files,
      skill.path,
    );
    return;
  }
  if (run.write) {
    // Edits were looked for before the fetch; one saved since then is caught here.
    const publishing = join(ctx.storeDir, "publishing", skill.name);
    writeJson(join(publicationPaths(ctx.storeDir, skill.name), "paths.json"), {
      [treeKey(record.hashes)]: {
        path: record.path ?? null,
        commit: record.commit === undefined ? state.commit : record.commit,
      },
      [treeKey(incoming)]: { path: skill.path ?? null, commit: run.commit },
    });
    replaceDir(ctx.places, from, publishing);
    const late = replaceUnchanged(ctx.places, publishing, paths.live, record.hashes);
    if (late.length > 0) {
      rmSync(publishing, { recursive: true, force: true });
      run.edited.set(skill.name, late);
      out.edited.push({ skill: skill.name, files: late });
      holdVendored(state, ctx, run, skill.name, from, "edited", files, skill.path);
      return;
    }
    replaceDir(ctx.places, publishing, paths.base);
    rmSync(publishing, { recursive: true, force: true });
    rmSync(paths.upstream, { recursive: true, force: true });
    state.skills[skill.name] = installedRecord(source, run, incoming, skill.path);
    delete state.pending[skill.name];
  }
  reportVendoredUpdate(source, out, skill, files);
}

function dropVendoredSkill(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  run: ApplyRun,
  name: string,
  record: InstalledCopy,
  heldBack: ReadonlySet<string>,
  reviewRemovals: ReadonlySet<string> | undefined,
) {
  const paths = storePaths(ctx.storeDir, name);
  if (heldBack.has(name)) {
    out.skills.push({ name, dir: paths.live, path: record.path });
    return;
  }
  if (run.edited.has(name) || (run.review && (reviewRemovals?.has(name) ?? true))) {
    if (run.edited.has(name))
      out.warnings.push(`${source.id}: ${name} is gone upstream but has local edits, so it stays`);
    else holdVendored(state, ctx, run, name, undefined, "review", Object.keys(record.hashes));
    out.skills.push({
      name,
      dir: paths.live,
      path: record.path,
      retainedRemoval: true,
    });
    return;
  }
  if (run.write) {
    // Edits were looked for before the fetch; one saved since then keeps the skill.
    const late = removeUnchanged(ctx.places, paths.live, record.hashes);
    if (late.length > 0) {
      out.edited.push({ skill: name, files: late });
      out.warnings.push(`${source.id}: ${name} is gone upstream but has local edits, so it stays`);
      out.skills.push({
        name,
        dir: paths.live,
        path: record.path,
        retainedRemoval: true,
      });
      return;
    }
    for (const dir of Object.values(paths)) rmSync(dir, { recursive: true, force: true });
    rmSync(publicationPaths(ctx.storeDir, name), { recursive: true, force: true });
    delete state.skills[name];
    delete state.pending[name];
  }
  out.removed.push(name);
}

function applyVendored(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  chosen: Found[],
  staged: Map<string, string>,
  {
    rebuilt,
    firstRun,
    earlier,
    commit,
    heldBack = new Set(),
    reviewRemovals,
  }: {
    /** Skills whose install record was rebuilt from the store this run. */
    rebuilt: readonly string[];
    firstRun: boolean;
    /**
     * Skills without an install record whose copy is an earlier upstream version, unedited, and
     * the copy's hashes then.
     */
    earlier: ReadonlyMap<string, Hashes>;
    commit?: string;
    /** Skills upstream still has but whose download was refused: their copy stays as it is. */
    heldBack?: ReadonlySet<string>;
    reviewRemovals?: ReadonlySet<string>;
  },
) {
  const run: ApplyRun = {
    write: !ctx.dryRun,
    review: source.update === "review" && !ctx.apply,
    commit,
    edited: new Map(out.edited.map((entry) => [entry.skill, entry.files])),
    pending: new Map(),
  };
  for (const skill of chosen) {
    const from = staged.get(skill.name);
    if (from)
      applyVendoredSkill(source, state, ctx, out, run, skill, from, { rebuilt, firstRun, earlier });
  }
  for (const entry of out.pending)
    if (heldBack.has(entry.skill) && !run.pending.has(entry.skill))
      run.pending.set(entry.skill, entry);
  const kept = new Set(chosen.filter((skill) => staged.has(skill.name)).map((skill) => skill.name));
  for (const [name, record] of Object.entries(state.skills))
    if (!kept.has(name))
      dropVendoredSkill(source, state, ctx, out, run, name, record, heldBack, reviewRemovals);
  out.pending = [...run.pending.values()].sort((a, b) => (a.skill < b.skill ? -1 : 1));
  if (run.write)
    for (const name of Object.keys(state.pending))
      if (!run.pending.has(name)) {
        delete state.pending[name];
        rmSync(storePaths(ctx.storeDir, name).upstream, { recursive: true, force: true });
      }
  if (firstRun && out.added.length > 0) out.status = "installed";
  else if (out.updated.length > 0 || out.added.length > 0 || out.removed.length > 0)
    out.status = "updated";
  else if (out.pending.some((entry) => entry.reason === "review")) out.status = "review";
}

/** Every file a hook pattern for this source could match, named as in `changed`. */
export async function sourceFiles(
  places: Places,
  source: Source,
  result: SourceResult,
): Promise<string[]> {
  if (source.kind === "clone") {
    const listed = await git(["ls-files", "-z"], { cwd: source.path, allowFail: true });
    return listed.code === 0 ? listed.stdout.split("\0").filter(Boolean) : [];
  }
  return [
    ...result.skills.flatMap((skill) =>
      listFiles(places, skill.dir).map((file) => `${filesAt(source, skill)}${file}`),
    ),
    ...result.files.map((entry) => entry.path),
  ];
}

export async function syncSource(
  source: Source,
  state: SourceState,
  ctx: SourceContext,
): Promise<SourceResult> {
  if (!ctx.dryRun) mkdirSync(ctx.storeDir, { recursive: true });
  switch (source.kind) {
    case "clone": {
      const out = await syncClone(source, state, ctx);
      if (existsSync(source.path)) inPlaceFiles(source, state, out, source.path);
      return out;
    }
    case "local": {
      const out = await syncLocal(source, state, ctx);
      if (!out.error) inPlaceFiles(source, state, out, source.local);
      return out;
    }
    case "git":
    case "index":
    case "npm":
      return syncVendored(source, state, ctx);
    default: {
      const exhaustive: never = source;
      return exhaustive;
    }
  }
}

// ---------------------------------------------------------------------------
// Files besides skills: instruction files, subagents and commands, and the MCP and hook
// definition files (see files.ts).

/** The kinds of files a source gives now or gave before, whose items sync looks at. */
const fileKindsOf = (source: Source, state: SourceState): ItemKind[] =>
  ITEM_KINDS.filter((kind) => source.files?.[kind] !== undefined || state.files?.[kind]);

/** A definition file's text, or undefined when it can't be read. */
function definitionText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * A kind's records shaped as a source's, so the store code for skills keeps its items: an item is
 * a folder of one file, named by `itemName`. The view shares its records with `state`.
 */
function itemsView(state: SourceState, kind: ItemKind) {
  const files = (state.files ??= {});
  const records = (files[kind] ??= { items: dict(), pending: dict() });
  return { view: { ...state, skills: records.items, pending: records.pending }, records };
}

/** Forgets a kind with nothing recorded, and its store folder. */
function dropKindIfEmpty(state: SourceState, kind: ItemKind, dir: string, write: boolean) {
  const items = state.files?.[kind];
  if (items && (Object.keys(items.items).length > 0 || Object.keys(items.pending).length > 0))
    return;
  if (state.files) delete state.files[kind];
  if (state.files && Object.keys(state.files).length === 0) delete state.files;
  if (write && existsSync(dir)) dropEmptyKind(dir);
}

/**
 * Takes what the store code reported for a kind's items into the source's result, named by item
 * id (`<kind>/<path>`), as `diff`, `merge` and the report name them.
 */
function mergeItems(out: SourceResult, sub: SourceResult, kind: ItemKind, names: string[]) {
  const id = (name: string) => itemId(kind, itemPath(name));
  const known = [...new Set(names)].sort((a, b) => b.length - a.length);
  const escaped = known.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = known.length > 0 ? new RegExp(escaped.join("|"), "g") : undefined;
  out.added.push(...sub.added.map(id));
  out.updated.push(...sub.updated.map(id));
  out.removed.push(...sub.removed.map(id));
  out.changed.push(...sub.changed);
  out.edited.push(...sub.edited.map((entry) => ({ ...entry, skill: id(entry.skill) })));
  out.pending.push(...sub.pending.map((entry) => ({ ...entry, skill: id(entry.skill) })));
  out.warnings.push(
    ...sub.warnings.map((warning) =>
      pattern ? warning.replace(pattern, (name) => id(name)) : warning,
    ),
  );
  if (sub.added.length + sub.updated.length + sub.removed.length > 0) {
    if (out.status === "unchanged" || out.status === "review") out.status = "updated";
  } else if (sub.pending.some((entry) => entry.reason === "review") && out.status === "unchanged")
    out.status = "review";
}

/**
 * Where a review-mode source's items were approved to go: the agents recorded at the last sync
 * that fetched it, or before one recorded them, a file's links. A definition is never linked, so
 * without a record this is undefined and the store's copies count as approved.
 */
function approvedTargets(
  source: VendoredSource,
  kind: ItemKind,
  { selected, instructionGlobs }: FileItems,
  ctx: SourceContext,
): Map<string, FileTarget[]> | undefined {
  const approved = new Map<string, FileTarget[]>();
  if (selected) {
    for (const [name, agents] of Object.entries(selected)) {
      const path = itemPath(name);
      const targets = findFileItems(source, kind, pathsLister([path]), []).get(path) ?? [];
      const retained = targets.filter(
        ({ agent }) =>
          agents.includes(agent) &&
          (kind !== "instructions" ||
            instructionGlobs?.[agent] === source.files?.instructions?.[agent]),
      );
      if (retained.length > 0) approved.set(path, retained);
    }
    return approved;
  }
  if (!isFileKind(kind)) return undefined;
  if (kind === "instructions") return approved;
  for (const [destination, link] of Object.entries(ctx.fileLinks ?? {})) {
    if (link.source !== source.id || link.kind !== kind) continue;
    if (!link.item.startsWith(`${kind}/`)) continue;
    const path = link.item.slice(kind.length + 1);
    const targets = findFileItems(source, kind, pathsLister([path]), []).get(path) ?? [];
    for (const target of targets) {
      if (target.agent !== link.agent) continue;
      if (targetPath(ctx.kinds, kind, target) === destination)
        approved.set(path, [...(approved.get(path) ?? []), target]);
    }
  }
  return approved;
}

function reviewFileRemovals(
  source: VendoredSource,
  kind: ItemKind,
  ctx: SourceContext,
  approved: ReadonlyMap<string, FileTarget[]>,
  root: string,
  list: FileLister,
): Map<string, FileTarget[]> {
  const prior = new Map(approved);
  if (kind === "instructions") {
    for (const [destination, link] of Object.entries(ctx.fileLinks ?? {})) {
      if (link.source !== source.id || link.kind !== kind) continue;
      if (!link.item.startsWith(`${kind}/`)) continue;
      const target = { agent: link.agent };
      if (targetPath(ctx.kinds, kind, target) !== destination) continue;
      const path = link.item.slice(kind.length + 1);
      prior.set(path, [...(prior.get(path) ?? []), target]);
    }
  }
  const removals = new Map<string, FileTarget[]>();
  for (const [path, targets] of prior) {
    if (list(path).includes(path)) continue;
    if (kind !== "instructions") {
      removals.set(path, targets);
      continue;
    }
    const missing = pathsLister([path]);
    const matching = findFileItems(source, kind, missing, []).get(path) ?? [];
    const unique = findFileItems(source, kind, (base) => [...list(base), ...missing(base)], []);
    const retained = matching.filter(
      ({ agent }) =>
        approved.get(path)?.some((target) => target.agent === agent) ||
        (targets.some((target) => target.agent === agent) &&
          unique.get(path)?.some((target) => target.agent === agent)),
    );
    if (retained.length) removals.set(path, retained);
  }
  return removals;
}

/**
 * Keeps a vendored source's files in its store, each kind in `<store>/<kind>`, as its skills are
 * kept: an edited copy holds the update, review mode waits for `update`, and an item the
 * manifest no longer names goes unless it has edits. Without `root` (offline, or the fetch failed)
 * the store keeps what it has.
 */
function vendoredFiles(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  out: SourceResult,
  root?: string,
  version?: string,
) {
  if (source.kind === "index") return;
  const firstRun = !state.fetchedAt;
  const reviewing = source.update === "review" && !ctx.apply;
  for (const kind of fileKindsOf(source, state)) {
    const { view, records } = itemsView(state, kind);
    const kindCtx = { ...ctx, storeDir: join(ctx.storeDir, kind) };
    const sub = result(source, "unchanged");
    for (const name of new Set([...Object.keys(view.skills), ...Object.keys(view.pending)]))
      if (segmentProblem(name)) {
        delete view.skills[name];
        delete view.pending[name];
      }
    if (!ctx.dryRun) recoverStore(kindCtx.storeDir);
    const rebuilt = rebuildRecords(ctx.places, view, kindCtx.storeDir);
    lookForEdits(source, view, kindCtx, sub);
    const selected = () =>
      findFileItems(source, kind, pathsLister(Object.keys(view.skills).map(itemPath)), []);
    const approved =
      source.update === "review" || kind === "mcp"
        ? approvedTargets(source, kind, records, ctx)
        : undefined;
    const retained = source.update === "review" && !approved ? selected() : approved;
    const list = root ? treeLister(root) : undefined;
    const found = list ? findFileItems(source, kind, list, sub.warnings) : (retained ?? selected());
    const removals =
      root && list && reviewing && retained
        ? reviewFileRemovals(source, kind, ctx, retained, root, list)
        : new Map<string, FileTarget[]>();
    /** Definition texts a dry run takes from the staged copy, which it never moves to the store. */
    const stagedTexts = new Map<string, string | undefined>();
    if (!root) sub.skills = keptSkills(view, kindCtx.storeDir);
    else {
      const staging = ctx.dryRun
        ? mkdtempSync(join(tmpdir(), `${ctx.places.program}-stage-`))
        : join(kindCtx.storeDir, `.stage-${process.pid}`);
      try {
        if (!ctx.dryRun) {
          rmSync(staging, { recursive: true, force: true });
          mkdirSync(staging, { recursive: true });
        }
        const chosen: Found[] = [];
        const staged = new Map<string, string>();
        const heldBack = new Set<string>();
        for (const path of found.keys()) {
          const name = itemName(path);
          const from = join(root, ...path.split("/"));
          if (statSync(from).size > SKILL_LIMITS.bytes) {
            sub.warnings.push(
              `${source.id}: skipped ${itemId(kind, path)}: it is larger than ${SKILL_LIMITS.bytes / 1024 / 1024} MB`,
            );
            if (view.skills[name]) heldBack.add(name);
            continue;
          }
          mkdirSync(join(staging, name), { recursive: true });
          copyFileSync(from, join(staging, name, posix.basename(path)));
          staged.set(name, join(staging, name));
          chosen.push({ name, path: posix.dirname(path) });
        }
        applyVendored(source, view, kindCtx, sub, chosen, staged, {
          rebuilt,
          firstRun,
          earlier: new Map(),
          heldBack,
          reviewRemovals: new Set([...removals.keys()].map(itemName)),
          commit: source.kind === "git" ? version : undefined,
        });
        if (ctx.dryRun && !isFileKind(kind))
          for (const name of [...sub.added, ...sub.updated]) {
            const dir = staged.get(name);
            if (dir !== undefined)
              stagedTexts.set(name, definitionText(join(dir, posix.basename(itemPath(name)))));
          }
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    }
    const fresh = new Set([...sub.added, ...sub.updated]);
    const selectedAgents = dict<string[]>();
    for (const item of sub.skills) {
      const path = itemPath(item.name);
      const file = join(item.dir, posix.basename(path));
      const text = isFileKind(kind)
        ? undefined
        : stagedTexts.has(item.name)
          ? stagedTexts.get(item.name)
          : definitionText(file);
      const agents = found.get(path) ?? removals.get(path) ?? [];
      if (agents.length > 0) selectedAgents[item.name] = agents.map((target) => target.agent);
      out.files.push({
        kind,
        path,
        file,
        agents,
        ...(fresh.has(item.name) ? { updated: true } : {}),
        ...(text === undefined ? {} : { text }),
      });
    }
    if (root && !ctx.dryRun) {
      if (retained || kind === "mcp") records.selected = selectedAgents;
      else delete records.selected;
      if (approved && kind === "instructions") {
        records.instructionGlobs = source.files?.instructions ?? dict();
      } else delete records.instructionGlobs;
    }
    mergeItems(out, sub, kind, [
      ...Object.keys(view.skills),
      ...sub.removed,
      ...sub.skills.map((item) => item.name),
    ]);
    dropKindIfEmpty(state, kind, kindCtx.storeDir, !ctx.dryRun);
  }
}

/**
 * The files of a working clone or local folder, linked where they are. A local folder's are
 * hashed, as its skills are, so hooks hear which changed.
 */
function inPlaceFiles(source: InPlaceSource, state: SourceState, out: SourceResult, root: string) {
  const follow = source.kind === "local" || source.followLinks;
  for (const kind of fileKindsOf(source, state)) {
    const found = findFileItems(
      source,
      kind,
      treeLister(root, { inPlace: true, followLinks: follow }),
      out.warnings,
    );
    const before = state.files?.[kind]?.items ?? {};
    const now = dict<{ hashes: Hashes; path: string }>();
    for (const [path, agents] of found) {
      const file = join(root, ...path.split("/"));
      let changed = false;
      if (source.kind === "local") {
        const name = itemName(path);
        const hashes = dict([[posix.basename(path), sha256(readFileSync(file))]]);
        now[name] = { hashes, path: posix.dirname(path) };
        changed = changedFiles(before[name]?.hashes ?? {}, hashes).length > 0;
        if (changed) out.changed.push(path);
      }
      const text = isFileKind(kind) ? undefined : definitionText(file);
      out.files.push({
        kind,
        path,
        file,
        agents,
        ...(changed ? { updated: true } : {}),
        ...(text === undefined ? {} : { text }),
      });
    }
    if (source.kind !== "local") continue;
    for (const name of Object.keys(before)) if (!now[name]) out.changed.push(itemPath(name));
    if (Object.keys(now).length > 0)
      (state.files ??= {})[kind] = { items: now, pending: state.files?.[kind]?.pending ?? dict() };
    else if (state.files) {
      delete state.files[kind];
      if (Object.keys(state.files).length === 0) delete state.files;
    }
  }
  if (source.kind === "local" && out.status === "unchanged" && out.changed.length > 0)
    out.status = "updated";
}
