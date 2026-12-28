import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { isDiagnostic, resolveSource, type SkillSource } from "skills";
import { skillsFetch } from "../skills-fetch.ts";
import { git } from "fleethosts/exec";
import type { Places } from "fleethosts/places";
import {
  assertSegment,
  copyResolved,
  fetchNpm,
  guardedFetch,
  hashDir,
  type Hashes,
  isRecord,
  listFiles,
  parseNpmSpec,
  recoverReplaced,
  sameTree,
  segmentProblem,
  sha256,
  skillBudget,
  SkillTooLargeError,
} from "../../io/index.ts";
import type { Source, VendoredSource } from "../plan.ts";
import { teamUrlProblem } from "../teamurl.ts";
import type { SourceState } from "../state.ts";
import {
  type SkillEntry,
  type SourceContext,
  SKILLS_OPTIONS,
  type Found,
  discover,
  linkedFolders,
} from "./discover.ts";
import { lookedAt, windowsNames, filesOnly, allGone, noSkills, fetchGitSource } from "./git.ts";

// A vendored source opened for reading, and the copies kept in its store.

/** A skill's three folders in its source's store. Throws for a name that is not one plain folder name. */
export function storePaths(storeDir: string, name: string) {
  assertSegment(name);
  return {
    live: join(storeDir, "live", name),
    base: join(storeDir, "base", name),
    upstream: join(storeDir, "upstream", name),
  };
}

/** Fetches a vendored source and returns the skills `skills` would install from it. */
export async function openVendored(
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
export const SOURCE_LIMITS = { files: 50_000, bytes: 1024 * 1024 * 1024 };

export function sourceBudget() {
  return { files: 0, bytes: 0 };
}

/**
 * The folder `skills` should copy the skill `name` from: `dir` itself, or, when `dir` holds links
 * to folders (which `skills` follows, so links that fan out to one another copy one folder
 * thousands of times), a copy beside `staging` that holds each folder once (see `copyResolved`).
 * Undefined, with a warning, for a skill past `SKILL_LIMITS` or the source's `SOURCE_LIMITS`.
 */
export function copyableSkill(
  places: Places,
  source: Source,
  name: string,
  dir: string,
  staging: string,
  budget: ReturnType<typeof sourceBudget>,
  warnings: string[],
): string | undefined {
  const refuse = (why: string) => {
    warnings.push(`${source.id}: skipped the skill "${name}": ${why}`);
    return undefined;
  };
  const admit = (at: string, files: number, bytes: number) => {
    if (budget.files + files > SOURCE_LIMITS.files)
      return refuse(`${source.id}'s skills hold more than ${SOURCE_LIMITS.files} files together`);
    if (budget.bytes + bytes > SOURCE_LIMITS.bytes)
      return refuse(
        `${source.id}'s skills hold more than ${SOURCE_LIMITS.bytes / 1024 ** 3} GB together`,
      );
    budget.files += files;
    budget.bytes += bytes;
    return at;
  };
  const one = skillBudget();
  let files = 0;
  let bytes = 0;
  const seen = { folderLinks: false };
  const measure = (current: string, rel: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      one.depth(childRel);
      if (entry.isDirectory()) measure(path, childRel);
      else if (entry.isSymbolicLink()) {
        let target;
        try {
          target = statSync(path);
        } catch {
          continue;
        }
        if (target.isDirectory()) seen.folderLinks = true;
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
    measure(dir, "");
    if (!seen.folderLinks) return admit(dir, files, bytes);
    const copy = join(staging, "fanned-from", name);
    const again = copyResolved(places, dir, copy, dir)
      .filter((link) => link.reason === "again")
      .map((link) => link.path);
    if (again.length > 0)
      warnings.push(
        `${source.id}: ${name}: left out ${again.length} link${again.length === 1 ? "" : "s"} to a folder the skill holds already (${again.slice(0, 3).join(", ")}${again.length > 3 ? ", …" : ""}); each folder is copied once`,
      );
    return admit(copy, listFiles(places, copy).length, bytesOf(places, copy));
  } catch (error) {
    if (error instanceof SkillTooLargeError) return refuse(error.message);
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
  const blobId = (bytes: Buffer) =>
    createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const ids = [blobId(data)];
  if (data.includes("\r\n"))
    ids.push(blobId(Buffer.from(data.toString("latin1").replace(/\r\n/g, "\n"), "latin1")));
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
export async function indexEntries(
  url: string,
): Promise<{ name: string; at: string }[] | undefined> {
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
export function keptSkills(state: SourceState, storeDir: string): SkillEntry[] {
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
export function recoverStore(storeDir: string) {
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
export function rebuildRecords(places: Places, state: SourceState, storeDir: string): string[] {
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

/** Whether a fetch gave the commit or version the source's last complete sync ended on. */
function sameRevision(
  source: VendoredSource,
  state: SourceState,
  { version, npmPackageKey }: { version: string | undefined; npmPackageKey?: string },
): boolean {
  // A well-known index has no version to compare.
  if (source.kind === "index" || version === undefined) return false;
  if (source.kind === "npm")
    return version === state.version && !!npmPackageKey && npmPackageKey === state.npmPackageKey;
  return version === state.commit;
}

/**
 * Whether a fetch brought nothing to apply: the same commit or version as last time, the same
 * skills, every one still in the store, and nothing waiting. Then nothing is staged or copied.
 */
export function nothingNew(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  opened: { version: string | undefined; npmPackageKey?: string },
  chosen: readonly Found[],
): boolean {
  if (!sameRevision(source, state, opened)) return false;
  if (Object.keys(state.pending).length > 0) return false;
  if (chosen.length !== Object.keys(state.skills).length) return false;
  return chosen.every(
    (skill) =>
      state.skills[skill.name]?.path === skill.path &&
      (source.kind !== "git" || !!state.skills[skill.name]?.commit) &&
      existsSync(storePaths(ctx.storeDir, skill.name).live),
  );
}

/**
 * The skills a fetch need not stage while others wait: installed from this same revision, with no
 * update held. A held one is always staged, since only the fetched copy shows whether the one in
 * the store is still whole, execute bits included.
 */
export function settledSkills(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
  opened: { version: string | undefined; npmPackageKey?: string },
  chosen: readonly Found[],
): ReadonlySet<string> {
  if (!sameRevision(source, state, opened)) return new Set();
  const settled = chosen.filter(({ name, path }) => {
    const record = state.skills[name];
    if (!record || record.path !== path || Object.hasOwn(state.pending, name)) return false;
    // A skill refused at this revision keeps the record of an earlier one.
    const installed =
      source.kind === "npm"
        ? record.version === opened.version && record.npmPackageKey === opened.npmPackageKey
        : record.commit === opened.version;
    return installed && existsSync(storePaths(ctx.storeDir, name).live);
  });
  return new Set(settled.map((skill) => skill.name));
}

export const publicationPaths = (storeDir: string, name: string) =>
  join(storeDir, "publication-paths", name);

export const treeKey = (hashes: Hashes) =>
  sha256(
    JSON.stringify(
      Object.keys(hashes)
        .sort()
        .map((file) => [file, hashes[file]]),
    ),
  );
