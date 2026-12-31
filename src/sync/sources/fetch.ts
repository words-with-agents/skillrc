import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { installSkills, resolveSource, type SkillSource } from "skills";
import { withSkillsFetch } from "../skills-fetch.ts";
import type { Places } from "fleethosts/places";
import {
  errorMessage,
  countCopies,
  type FetchBudget,
  globBase,
  guardedFetch,
  hashDir,
  type Hashes,
  isRecord,
  listFiles,
  nameKey,
  sameTree,
  segmentProblem,
  SKILL_LIMITS,
  tarFileSizes,
  createCappedFetch,
  dict,
  sameValue,
  zipEntries,
} from "../../io/index.ts";
import type { IndexSource, VendoredSource } from "../plan.ts";
import { teamUrlProblem } from "../teamurl.ts";
import type { IndexArchive, PendingUpdate, SourceState } from "../state.ts";
import {
  type SourceResult,
  type SourceContext,
  result,
  neverFetched,
  SKILLS_OPTIONS,
  type Found,
  plainNames,
  select,
  escapingSkills,
  discover,
  type LinkedFolder,
  linkedFolders,
  unfetchedSubmodules,
  withBase,
} from "./discover.ts";
import { gitDiscovery, noSkills } from "./git.ts";
import {
  storePaths,
  openVendored,
  SOURCE_LIMITS,
  sourceBudget,
  copyableSkill,
  keptSkills,
  recoverStore,
  rebuildRecords,
  nothingNew,
  settledSkills,
  treeKey,
} from "./store.ts";
import {
  lookForEdits,
  heldBackFromIndex,
  linkedSkillMds,
  carryRenames,
  applyVendored,
} from "./apply.ts";
import { vendoredFiles } from "./items.ts";

// Fetching a vendored source and staging what it brings.

/**
 * Starts one read of an index source's site, which brings all its skills into memory. `received` is
 * told the size of what arrives.
 */
export function readIndex(
  places: Places,
  storeDir: string,
  source: IndexSource,
  state: SourceState,
  signal: AbortSignal | undefined,
  received?: (bytes: number) => void,
) {
  // `skills` downloads and unpacks an index's archives itself, with no limit on either.
  /** Downloads that were stopped, as `<url>: <why>`. */
  const refused: string[] = [];
  /** Skills whose archive did not match its digest, with the digest received. */
  const mismatched = new Map<string, string>();
  const budget = indexBudget(places, storeDir, source, state, received);
  const network = source.via === undefined ? globalThis.fetch : guardedFetch(teamUrlProblem);
  const capped = createCappedFetch(places, refused, budget, network);
  const checked = digestFetch(capped, mismatched, refused);
  const handle = withSkillsFetch(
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
    () => resolveSource(source.index, { config: SKILLS_OPTIONS, signal }),
  ).catch((error: unknown) => {
    // `skills` fails when an index gives it no skill, as when all are unchanged.
    if (budget.unchanged.size === 0) throw error;
    return noSkills(source.index);
  });
  return { refused, mismatched, budget, handle };
}

export type IndexRead = ReturnType<typeof readIndex>;

/** Drops the skills of a read no turn uses. */
export const discard = (read: IndexRead) =>
  read.handle.then(
    (handle) => handle.dispose(),
    () => {},
  );

/** Opens the read made before this turn, or a new one when there is none or its skips are stale. */
async function openIndex(source: IndexSource, state: SourceState, ctx: SourceContext) {
  const ahead = await ctx.indexAhead?.(source);
  // This turn may have found an edit or lost a copy since, so an archive skipped then is needed.
  if (ahead?.budget.stillUnchanged(state)) return ahead;
  if (ahead) await discard(ahead);
  return readIndex(ctx.places, ctx.storeDir, source, state, ctx.signal);
}

export async function syncVendored(
  source: VendoredSource,
  state: SourceState,
  ctx: SourceContext,
): Promise<SourceResult> {
  const site: { read?: IndexRead } = {};
  const out = await fetchVendored(source, state, ctx, site);
  out.warnings.push(...(site.read?.refused ?? []).map((why) => `${source.id}: refused ${why}`));
  return out;
}

/** An index file of a well-known source, at either path `skills` reads. */
const INDEX_FILE = /\/\.well-known\/(?:agent-skills|skills)\/index\.json$/;

type IndexEntries = { name: string; at: string; digest?: string }[];

/**
 * The copy limits for an index source's downloads, which `skills` makes itself: `SKILL_LIMITS` for
 * each skill and `SOURCE_LIMITS` for all of them. A v0.1 index lists each skill's files, so a
 * skill that lists too many or too deep is refused before any is fetched; an archive is measured
 * unpacked. A refused skill's name goes into `skipped`, with why.
 *
 * An archive whose digest is the one the skill was installed from is not downloaded, and the skill's
 * name goes into `unchanged`.
 */
function indexBudget(
  places: Places,
  storeDir: string,
  source: IndexSource,
  known: SourceState,
  received?: (bytes: number) => void,
): FetchBudget & {
  skipped: Map<string, string>;
  unchanged: Map<string, string>;
  /** Whether every archive in `unchanged` is still the one its skill was installed from. */
  stillUnchanged(state: SourceState): boolean;
  archiveOf(name: string): IndexArchive | undefined;
  listed(state: SourceState): IndexEntries | undefined;
} {
  const unchanged = new Map<string, string>();
  const requested = new Set<string>();
  const measured = new Map<string, IndexArchive>();
  /** Whether each archive's URL and each index's names tell one skill from another. */
  let distinct = true;
  const attempted = new Set<IndexEntries>();
  const skipped = new Map<string, string>();
  type Download = { name: string; digest?: string; entries: IndexEntries };
  const archives = new Map<string, Download>();
  const folders = new Map<string, Download>();
  const total = { files: 0, bytes: 0 };
  const bytes = new Map<string, number>();
  const skillOf = (url: string) => {
    const archive = archives.get(url);
    if (archive !== undefined) return archive;
    for (const [folder, download] of folders) if (url.startsWith(folder)) return download;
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
  const depthOf = (path: string) => path.split("/").length;
  const tooDeep = (path: string) => depthOf(path) > SKILL_LIMITS.depth;
  /** The archive of `digest` the skill `name` was installed from, or left out with. */
  const archiveIn = (state: SourceState, name: string, digest: string) => {
    const chosen = select(source, [{ name }], []).length > 0;
    const archive = chosen ? state.skills[name]?.archive : state.leftOut?.[name];
    if (
      archive?.digest !== digest ||
      (chosen &&
        (Object.hasOwn(state.pending, name) || !existsSync(storePaths(storeDir, name).live)))
    )
      return undefined;
    return archive;
  };
  const isUnchanged = (url: string, name: string, digest: string) => {
    if (!distinct || (source.via !== undefined && teamUrlProblem(url))) return false;
    const archive = archiveIn(known, name, digest);
    if (!archive || archive.files > SKILL_LIMITS.files || archive.depth > SKILL_LIMITS.depth)
      return false;
    return count(name, archive.files, archive.bytes) === undefined;
  };
  const learn = (url: string, body: Uint8Array) => {
    let index: unknown;
    try {
      index = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return;
    }
    if (!isRecord(index) || !Array.isArray(index.skills)) return;
    const entries: IndexEntries = [];
    const found = new Map<string, Download>();
    for (const entry of index.skills) {
      if (!isRecord(entry) || typeof entry.name !== "string") continue;
      const name = entry.name;
      const digest = typeof entry.digest === "string" ? entry.digest : undefined;
      const download = { name, digest, entries };
      const folder = new URL(`./${name}/`, url).toString();
      let at = folder;
      if (typeof entry.url === "string")
        try {
          at = new URL(entry.url, url).toString();
          if (found.has(at)) distinct = false;
          found.set(at, download);
        } catch {
          // A url that does not parse is never downloaded, so no archive is checked against it.
        }
      entries.push({ name, at, digest });
      if (!Array.isArray(entry.files)) continue;
      folders.set(new URL(`${encodeURIComponent(name)}/`, url).toString(), download);
      folders.set(folder, download);
      const files = entry.files.filter((file): file is string => typeof file === "string");
      if (files.length > SKILL_LIMITS.files)
        skip(name, `it lists more than ${SKILL_LIMITS.files} files`);
      const deep = files.find(tooDeep);
      if (deep) skip(name, `it nests folders more than ${SKILL_LIMITS.depth} deep (${deep})`);
    }
    if (new Set(entries.map(({ name }) => name)).size < entries.length) distinct = false;
    const [shared] = [...found.keys()].flatMap((at) => archives.get(at) ?? []);
    // The same list at both paths is one index; lists that only overlap cannot be told apart.
    if (shared && sameValue(shared.entries, entries)) return;
    if (shared) distinct = false;
    for (const [at, download] of found) archives.set(at, download);
  };
  return {
    skipped,
    unchanged,
    archiveOf: (name) => (distinct ? measured.get(name) : undefined),
    stillUnchanged: (state) =>
      [...unchanged].every(([name, digest]) => archiveIn(state, name, digest) !== undefined),
    received,
    listed(state) {
      const snapshots = [...attempted];
      const current = snapshots.pop();
      if (!current || !snapshots.length) return current;
      // A fallback may omit installed or pending skills whose primary downloads all failed.
      const names = new Set(current.map(({ name }) => name));
      return current.concat(
        snapshots
          .flat()
          .filter(
            ({ name }) =>
              (Object.hasOwn(state.skills, name) || Object.hasOwn(state.pending, name)) &&
              !names.has(name),
          ),
      );
    },
    before(url) {
      const download = skillOf(url);
      // An index with an unchanged skill is the one in use, though `skills` got nothing from it for
      // that skill and goes on to the next index, or to the source itself, when nothing else came.
      if (
        unchanged.size > 0 &&
        (!download || !attempted.has(download.entries) || requested.has(url))
      )
        return "is not needed: the index in use lists unchanged skills";
      // What comes next is not from the archives measured so far, even under the same name.
      if (!download || !attempted.has(download.entries)) measured.clear();
      if (!download) return undefined;
      requested.add(url);
      // Discovery tries the next index only if all downloads from this one fail.
      // Reading the index again could mistake a failed download for a removal.
      attempted.add(download.entries);
      const why = skipped.get(download.name);
      if (why !== undefined) return `was refused: ${why}`;
      const { name, digest } = download;
      if (digest === undefined || !isUnchanged(url, name, digest)) return undefined;
      unchanged.set(name, digest);
      return "is unchanged";
    },
    after(url, body, unpacked) {
      if (unpacked) received?.(unpacked.byteLength);
      if (INDEX_FILE.test(urlPath(url))) {
        learn(url, body);
        return undefined;
      }
      const download = skillOf(url);
      if (download === undefined) return undefined;
      const { name, digest } = download;
      const refused = skipped.get(name);
      if (refused !== undefined) return `was refused: ${refused}`;
      if (!archives.has(url)) {
        const over = count(name, 1, body.byteLength);
        return over === undefined ? undefined : skip(name, over);
      }
      let files = 0;
      let size = 0;
      let depth = 0;
      try {
        for (const entry of archiveFiles(places, url, body, unpacked)) {
          const path = entry.name.replace(/^\.\//, "");
          if (tooDeep(path))
            return skip(
              name,
              `it nests folders more than ${SKILL_LIMITS.depth} deep (${entry.name})`,
            );
          files++;
          size += entry.size;
          depth = Math.max(depth, depthOf(path));
        }
      } catch (error) {
        return skip(name, errorMessage(error));
      }
      if (files > SKILL_LIMITS.files)
        return skip(name, `it holds more than ${SKILL_LIMITS.files} files`);
      if (digest !== undefined) measured.set(name, { digest, files, bytes: size, depth });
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
 * Checks every archive an index lists against the digest the index gives,
 * before `skills` sees it. `skills` gives up on the whole index at the first mismatch; here a
 * mismatched archive reads as a failed download instead, which drops only its skill, and its name
 * goes into `mismatched` with the digest received.
 */
function digestFetch(
  original: typeof fetch,
  mismatched: Map<string, string>,
  refused: string[],
): typeof fetch {
  const expected = new Map<string, { name: string; digest: string }>();
  return async (input, init) => {
    const response = await original(input, init);
    const url = input instanceof Request ? input.url : String(input);
    const path = urlPath(url);
    const listed = expected.get(url);
    if (!response.ok) {
      // A missing discovery endpoint is normal, a missing skill download is a failure.
      if (!INDEX_FILE.test(path)) refused.push(`${url}: HTTP ${response.status}`);
      return response;
    }
    if (!listed && !INDEX_FILE.test(path)) return response;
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

export function pendingGitBase(pending: PendingUpdate | undefined, hashes: Hashes) {
  if (pending?.commit && pending.path !== undefined && pending.tree === treeKey(hashes))
    return { path: pending.path, commit: pending.commit };
}

/** The npm revision of a held update, when `hashes` are the held copy's. */
export function pendingNpmRevision(pending: PendingUpdate | undefined, hashes: Hashes) {
  const verified = pending?.tree === treeKey(hashes) ? pending : undefined;
  return { version: verified?.version, npmPackageKey: verified?.npmPackageKey };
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
  state: SourceState,
  ctx: SourceContext,
  opened: Opened,
  out: SourceResult,
  budget: ReturnType<typeof indexBudget> | undefined,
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
  if (budget && budget.unchanged.size > 0) {
    const names = new Set([...budget.unchanged.keys(), ...found.map(({ name }) => name)]);
    const listed = budget.listed(state)?.filter(({ name }) => names.has(name)) ?? [];
    found.splice(0, found.length, ...listed.map(({ name }) => ({ name })));
  }
  const linked = opened.root ? linkedFolders(source, opened.root, found, out.warnings) : [];
  found.push(...linked);
  if (opened.root)
    unfetchedSubmodules(ctx.places, source, opened.root, found, opened.submodules, out.warnings);
  const chosen = select(source, plainNames(source, found, out.warnings), out.warnings);
  if (budget) {
    const names = new Set(chosen.map(({ name }) => name));
    const leftOut = dict<IndexArchive>();
    for (const { name } of found) {
      const archive = budget.unchanged.has(name) ? state.leftOut?.[name] : budget.archiveOf(name);
      if (archive && !names.has(name)) leftOut[name] = archive;
    }
    if (Object.keys(leftOut).length > 0) state.leftOut = leftOut;
    else delete state.leftOut;
  }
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
  settled: ReadonlySet<string>,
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
  // Each skill's folder is measured before `skills` copies it, which follows folder links. Settled
  // skills are measured too: they count toward the source's limits, and their warnings still show.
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
    if (dir) {
      if (!settled.has(skill.name)) fanned.push({ skill, dir });
    } else retainRefused(skill.name);
    return false;
  });
  const names = fromHandle.map((skill) => skill.name).filter((name) => !settled.has(name));
  if (names.length > 0)
    for (const target of await install(opened.handle, names, staging))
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
        if (settled.has(name)) continue;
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
  /** Holds the read of an index source, once there is one. */
  site: { read?: IndexRead },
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
    opened = await openVendored(source, state, ctx, out.warnings, async (index) => {
      site.read = await openIndex(index, state, ctx);
      return site.read.handle;
    });
  } catch (error) {
    ctx.signal?.throwIfAborted();
    out.status = "error";
    // Every archive was refused, for its digest or the copy limits, which leaves `skills` with
    // nothing to read, and it says only that a download failed.
    const refusals = [
      ...[...(site.read?.mismatched ?? [])].map(([name, digest]) => mismatchText(name, digest)),
      ...[...(site.read?.budget.skipped ?? [])].map(
        ([name, why]) => `skipped the skill "${name}": ${why}`,
      ),
    ];
    out.error = refusals.length > 0 ? refusals.join("; ") : errorMessage(error);
    out.skills = keptSkills(state, ctx.storeDir);
    vendoredFiles(source, state, ctx, out);
    if (out.skills.length > 0 || out.files.length > 0)
      out.warnings.push(
        `${source.id}: kept the last good copy (${state.fetchedAt ?? "unknown date"})`,
      );
    return out;
  }
  const { read } = site;
  const budget = read?.budget;
  let staging: string | undefined;
  const run: FetchRun = {
    heldBack: new Set(),
    installFailures: new Map(),
    staged: new Map(),
  };
  try {
    ctx.signal?.throwIfAborted();
    const { chosen, linked } = foundSkills(source, state, ctx, opened, out, budget);
    if (read) holdMismatched(source, state, ctx, out, run, read.mismatched);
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
    const settled = budget
      ? new Set(chosen.map(({ name }) => name).filter((name) => budget.unchanged.has(name)))
      : settledSkills(source, state, ctx, opened, chosen);
    // In the store, on its file system, so what is staged is renamed into place, not copied.
    if (ctx.dryRun) staging = mkdtempSync(join(tmpdir(), `${ctx.places.program}-stage-`));
    else {
      staging = join(ctx.storeDir, `.stage-${process.pid}`);
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(staging, { recursive: true });
    }
    await stageSkills(source, state, ctx, out, run, opened, staging, chosen, linked, settled);
    if (read)
      heldBackFromIndex(source, state, ctx, out, {
        listed: read.budget.listed(state),
        staged: run.staged,
        settled,
        mismatched: read.mismatched,
        refused: read.refused,
        skipped: read.budget.skipped,
        installFailures: run.installFailures,
        heldBack: run.heldBack,
      });
    countCopies(
      [...run.staged.values()].reduce((sum, dir) => sum + listFiles(ctx.places, dir).length, 0),
    );
    if (opened.root) linkedSkillMds(source, opened.root, chosen, run.staged, out.warnings);
    const earlier = await earlierCopies(ctx, state, opened, chosen, run.staged);
    ctx.signal?.throwIfAborted();
    carryRenames(state, ctx, out, chosen, run.staged, settled);
    applyVendored(source, state, ctx, out, chosen, run.staged, {
      rebuilt,
      firstRun,
      earlier,
      heldBack: run.heldBack,
      settled,
      commit: source.kind === "git" ? opened.version : undefined,
      version: source.kind === "npm" ? opened.version : undefined,
      npmPackageKey: opened.npmPackageKey,
      archiveOf: budget?.archiveOf,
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
    out.error = errorMessage(error);
    out.skills = keptSkills(state, ctx.storeDir);
    out.files = [];
    vendoredFiles(source, state, ctx, out);
  } finally {
    await opened.handle.dispose();
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
  return out;
}
