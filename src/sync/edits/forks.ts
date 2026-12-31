import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, GitError, hasControllingTerminal } from "fleethosts/exec";
import { type Places, placePaths } from "fleethosts/places";
import {
  type CachedClone,
  changedFiles,
  changedModes,
  cloneKey,
  executables,
  fetchClone,
  gitUrl,
  hashDir,
  isCommitRef,
  lstat,
  nameKey,
  repoKey,
  sha256,
  UserError,
} from "../../io/index.ts";
import { type Fork, type Plan } from "../plan.ts";
import { teamGitProblem } from "../teamurl.ts";
import { FORK_TREE_VERSION, type ForkState, type State } from "../state.ts";
import { PROMPT_MS, runTogether } from "../sources/clones.ts";
import { confine } from "./locate.ts";

function forkGitSource(loaded: Plan, fork: Fork) {
  return loaded.sources.find(
    (candidate) => candidate.kind === "git" && repoKey(candidate.git) === repoKey(fork.from),
  );
}

function nonGitFork(loaded: Plan, fork: Fork): boolean {
  if (fork.from.startsWith("npm:")) return true;
  if (fork.upstream !== undefined) return fork.upstream === "index";
  return (
    loaded.sources.some((source) => source.kind === "index" && source.index === fork.from) &&
    !(isCommitRef(fork.base ?? "") && forkGitSource(loaded, fork))
  );
}

/** Index and npm forks have no Git history to compare with. */
export function gitFork(places: Places, loaded: Plan, name: string, fork: Fork) {
  if (nonGitFork(loaded, fork))
    throw new UserError(
      `${name} was forked from ${fork.from}, which is not a git repository, so ${places.program} has no upstream version to compare with; compare by hand, or fork it again from a git source`,
    );
}

const forkCache = (places: Places) => join(placePaths(places).cache(), "forks");

/** The fork's folder in a checkout of its upstream, which must not lead out of the repository. */
function forkFolder(places: Places, clone: CachedClone, path: string): string {
  const dir = join(clone.dir, path);
  confine(places, clone.dir, dir, "read it as the fork's upstream");
  return dir;
}

/** A partial checkout is sure to have every file of a folder only when that folder has a SKILL.md. */
const mayLackFiles = (clone: CachedClone, dir: string) =>
  clone.skillsOnly === true && !lstat(join(dir, "SKILL.md"))?.isFile();

/** Git lists the link itself, never the paths reached through it. */
function hasLinkedParent(root: string, path: string) {
  for (
    let parent = dirname(path);
    parent !== root && parent !== dirname(parent);
    parent = dirname(parent)
  )
    if (lstat(parent)?.isSymbolicLink()) return true;
  return false;
}

/** The fork's folder at `ref`, downloading only the repository's skills when that is enough. */
export async function forkUpstream(
  places: Places,
  fork: { from: string; path: string },
  ref?: string,
  { team = false, fetch = fetchClone }: { team?: boolean; fetch?: typeof fetchClone } = {},
) {
  const url = gitUrl(fork.from);
  const cache = forkCache(places);
  const check = team ? teamGitProblem : undefined;
  let clone = await fetch(places, url, ref, cache, { skillsOnly: true, check });
  const dir = forkFolder(places, clone, fork.path);
  if (mayLackFiles(clone, dir)) {
    if (existsSync(dir) || hasLinkedParent(clone.dir, dir))
      clone = await fetch(places, url, ref, cache, { check });
    else {
      // Git pathspecs can miss a replacement file on a case-insensitive filesystem.
      const listed = await git(["ls-tree", "-rz", "--name-only", "--full-tree", clone.commit], {
        cwd: join(cache, `${cloneKey(url, ref)}.git`),
        allowFail: true,
      });
      const fold = (path: string) => path.split("/").map(nameKey).join("/");
      const key = fold(fork.path);
      if (listed.code !== 0 || listed.stdout.split("\0").some((file) => fold(file) === key))
        clone = await fetch(places, url, ref, cache, { check });
    }
  }
  return { dir: forkFolder(places, clone, fork.path), commit: clone.commit };
}

/** The fork's base folder upstream, or undefined when the fork records no base. */
export async function forkBase(places: Places, fork: Fork, team = false, fetch = fetchClone) {
  if (fork.base === undefined) return undefined;
  return (await forkUpstream(places, fork, fork.base, { team, fetch })).dir;
}

function forkRepositoryLabel(from: string): string {
  if (/^[a-z][\w+.-]*:\/\//i.test(from)) {
    try {
      const url = new URL(from);
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      return url.href;
    } catch {
      return "upstream repository";
    }
  }
  if (from.includes("::") || from.includes("://")) return "upstream repository";
  return from.replace(/^[^@/:\\]+@(?=[^/:\\]+:)/, "");
}

/** A fork that changed upstream, as a sync reports it. */
interface ForkUpdate {
  /** Where the fork came from: its source's id, or a credential-free repository label. */
  source: string;
  skill: string;
  files: string[];
}

/** Where a fork's upstream folder is now: the commit, and the folder at that commit. */
interface ForkHead {
  source: string;
  commit: string;
  team: boolean;
  dir: () => Promise<string>;
}

/** What a sync found out about one fork. */
interface ForkCheck {
  warning?: string;
  record?: ForkState;
  update?: ForkUpdate;
}

/** A failure before this is a dropped or refused connection, not a server too slow to ask again. */
const DROPPED_MS = 1_000;

/**
 * The fetches of one sync's forks. The checkout of a default branch that was fetched is read as it
 * is from then on, and a ref whose fetch failed is not asked for again: each of its forks would wait
 * as long as the first. Once in a sync, a repository that fails fast is tried again. With `together`,
 * repositories are fetched beside each other, so git has no terminal to ask for a password in; the
 * second try and the fetches after it have the terminal, and run one at a time.
 */
function forkFetches(together: boolean): typeof fetchClone {
  const fetched = new Set<string>();
  const failed = new Map<string, unknown>();
  const retried = new Set<string>();
  const signal = together ? new AbortController().signal : undefined;
  let alone: Promise<unknown> = Promise.resolve();
  return async (places, url, ref, root, options) => {
    const key = cloneKey(url, ref);
    // A concurrent diff or merge can refresh the checkout. Read its current commit with it.
    if (options?.skillsOnly && fetched.has(key))
      return fetchClone(places, url, ref, root, { ...options, readOnly: true });
    // A failed full checkout can leave a usable skills-only checkout for another fork.
    const failureKey = options?.skillsOnly ? key : `${key}:full`;
    if (failed.has(failureKey)) throw failed.get(failureKey);
    const repository = repoKey(url);
    const fetchAlone = () => {
      const turn = alone.then(() => fetchClone(places, url, ref, root, options));
      alone = turn.catch(() => {});
      return turn;
    };
    const fetchOrRetry = async () => {
      if (retried.has(repository)) return fetchAlone();
      const started = performance.now();
      try {
        return await fetchClone(places, url, ref, root, { ...options, signal });
      } catch (error) {
        const limit = signal && hasControllingTerminal() ? PROMPT_MS : DROPPED_MS;
        if (!(error instanceof GitError) || performance.now() - started >= limit) throw error;
        retried.add(repository);
        return fetchAlone();
      }
    };
    try {
      const clone = await fetchOrRetry();
      if (ref === undefined) fetched.add(key);
      return clone;
    } catch (error) {
      failed.set(failureKey, error);
      throw error;
    }
  };
}

/**
 * Compares each fork's `base` with the skill's folder at the commit upstream has now, and records
 * what it found in `state.forks`. Returns the forks whose upstream moved since the last sync that
 * looked, so a sync says so once; `status` says it until the fork is merged. A fork of a git
 * source in the manifest reads the commit that source synced to, and keeps what was found before
 * when that source did not update this run. A full online sync also checks standalone Git forks
 * with known Git provenance, fetching each repository once however many forks came from it. A fork
 * with no known Git origin is not fetched automatically. Up to four repositories are checked
 * together, the forks of each one after another, as they share its checkouts.
 */
export async function checkForks(
  places: Places,
  loaded: Plan,
  results: readonly { id: string; status: string; to?: string }[],
  state: State,
  cacheDir: string,
  fetchStandalone: boolean,
): Promise<{ updates: ForkUpdate[]; warnings: string[] }> {
  const updates: ForkUpdate[] = [];
  const warnings: string[] = [];
  const forks = (state.forks ??= {});
  const couldNotTell = (name: string, reason: string): ForkCheck => ({
    warning: `could not tell whether ${name} changed upstream since you forked it: ${reason}`,
  });
  for (const name of Object.keys(forks)) if (!(name in loaded.root.forks)) delete forks[name];
  const entries = Object.entries(loaded.root.forks).filter(([, fork]) => !nonGitFork(loaded, fork));
  const repositories = Map.groupBy(entries, ([, fork]) => repoKey(fork.from));
  const fetch = forkFetches(repositories.size > 1);
  const checkFork = async (name: string, fork: Fork): Promise<ForkCheck | undefined> => {
    let head: ForkHead;
    const source = forkGitSource(loaded, fork);
    if (source?.kind === "git") {
      const result = results.find((candidate) => candidate.id === source.id);
      if (!result?.to || result.status === "error") return undefined;
      head = {
        source: source.id,
        commit: result.to,
        team: source.via !== undefined,
        async dir() {
          const now = await fetchClone(
            places,
            gitUrl(source.git),
            source.ref,
            join(cacheDir, "git"),
            {
              offline: true,
              skillsOnly: true,
            },
          );
          const dir = forkFolder(places, now, fork.path);
          if (mayLackFiles(now, dir)) {
            const full = await forkUpstream(
              places,
              { from: source.git, path: fork.path },
              source.ref,
              { team: source.via !== undefined, fetch },
            );
            if (full.commit !== now.commit) throw new UserError("the fork moved during comparison");
            return full.dir;
          }
          return dir;
        },
      };
    } else {
      if (
        !fetchStandalone ||
        (fork.upstream !== "git" &&
          gitUrl(fork.from) === fork.from &&
          !isCommitRef(fork.base ?? ""))
      )
        return undefined;
      try {
        const { dir, commit } = await forkUpstream(places, fork, undefined, { fetch });
        head = {
          source: forkRepositoryLabel(fork.from),
          commit,
          team: false,
          dir: async () => dir,
        };
      } catch {
        return couldNotTell(name, "could not fetch or read the upstream skill");
      }
    }
    const known = forks[name];
    if (known && known.base === fork.base && known.upstream === head.commit) return undefined;
    let files: string[] = [];
    let tree = FORK_TREE_VERSION;
    // Without a base, nothing is known to be in common, so every upstream file counts as changed.
    if (fork.base === undefined || !head.commit.startsWith(fork.base.toLowerCase()))
      try {
        const base = await forkBase(places, fork, head.team, fetch);
        const dir = await head.dir();
        const upstream = hashDir(places, dir);
        const modes = executables(places, dir);
        const modeChanges = changedModes(base ? executables(places, base) : [], modes);
        const contentChanges = changedFiles(base ? hashDir(places, base) : {}, upstream);
        files = [...new Set([...contentChanges, ...modeChanges])].sort();
        tree += sha256(JSON.stringify([upstream, modes]));
      } catch {
        return couldNotTell(name, "could not compare the upstream skill with the recorded base");
      }
    const record = {
      ...(fork.base === undefined ? {} : { base: fork.base }),
      upstream: head.commit,
      tree,
      files,
    };
    // Said once for each new upstream version of the skill, not on every sync.
    const changed = files.length > 0 && (!known || known.base !== fork.base || known.tree !== tree);
    return { record, ...(changed && { update: { source: head.source, skill: name, files } }) };
  };
  const checks = new Map<string, ForkCheck | undefined>();
  await runTogether(
    [...repositories.values()].map((group) => async () => {
      for (const [name, fork] of group) checks.set(name, await checkFork(name, fork));
    }),
  );
  // In the plan's order, whichever repository answered first.
  for (const [name] of entries) {
    const { warning, record, update } = checks.get(name) ?? {};
    if (warning) warnings.push(warning);
    if (record) forks[name] = record;
    if (update) updates.push(update);
  }
  return { updates, warnings };
}

/** What `status` says of forks that need a first merge or have upstream changes. */
export function forkLines(places: Places, state: State, loaded?: Plan): string[] {
  const forks = loaded?.root.forks;
  const mergeable = (name: string) =>
    loaded === undefined || (forks?.[name] !== undefined && !nonGitFork(loaded, forks[name]));
  const missing = Object.entries(forks ?? state.forks ?? {})
    .filter(([name, fork]) => fork.base === undefined && mergeable(name))
    .map(
      ([name]) =>
        `${name}: no recorded merge base; \`${places.program} diff ${name}\` / \`${places.program} merge ${name}\``,
    );
  const changed = Object.entries(state.forks ?? {})
    .filter(
      ([name, fork]) =>
        fork.base !== undefined &&
        fork.files.length > 0 &&
        mergeable(name) &&
        (forks === undefined || forks[name]?.base === fork.base),
    )
    .map(
      ([name]) =>
        `${name}: upstream changed since you forked it; \`${places.program} diff ${name}\` / \`${places.program} merge ${name}\``,
    );
  return [...missing, ...changed];
}
