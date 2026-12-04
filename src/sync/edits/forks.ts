import { join } from "node:path";
import { GitError } from "fleethosts/exec";
import { type Places, placePaths } from "fleethosts/places";
import {
  changedFiles,
  changedModes,
  executables,
  fetchClone,
  gitUrl,
  hashDir,
  isCommitRef,
  repoKey,
  sha256,
  UserError,
} from "../../io/index.ts";
import { type Fork, type Plan } from "../plan.ts";
import { teamGitProblem } from "../teamurl.ts";
import { type State } from "../state.ts";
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

/** The fork's folder in its upstream repository, which must not lead out of the repository. */
export async function forkUpstream(
  places: Places,
  fork: { from: string; path: string },
  ref?: string,
  team = false,
) {
  const clone = await fetchClone(
    places,
    gitUrl(fork.from),
    ref,
    join(placePaths(places).cache(), "forks"),
    {
      check: team ? teamGitProblem : undefined,
    },
  );
  const dir = join(clone.dir, fork.path);
  confine(places, clone.dir, dir, `read it as the fork's upstream`);
  return { dir, commit: clone.commit };
}

/** Resolves a fork's base, with recovery guidance for the old importer's placeholder. */
export async function forkBase(
  places: Places,
  fork: Fork,
  key: string,
  team = false,
): Promise<string | undefined> {
  if (fork.base === undefined) return undefined;
  try {
    return (await forkUpstream(places, fork, fork.base, team)).dir;
  } catch (error) {
    if (
      fork.base === "unknown" &&
      error instanceof GitError &&
      error.result.stderr.split(/\r?\n/).includes("fatal: couldn't find remote ref unknown")
    )
      throw new UserError(
        `the upstream has no ref named "unknown"; if an older ${places.program} imported this fork without a known base, remove "base" from "forks".${JSON.stringify(key)} in your manifest and run \`${places.program} merge ${key}\` again`,
      );
    throw error;
  }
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
export interface ForkUpdate {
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

const FORK_TREE_VERSION = "v2:";

/**
 * Compares each fork's `base` with the skill's folder at the commit upstream has now, and records
 * what it found in `state.forks`. Returns the forks whose upstream moved since the last sync that
 * looked, so a sync says so once; `status` says it until the fork is merged. A fork of a git
 * source in the manifest reads the commit that source synced to, and keeps what was found before
 * when that source did not update this run. A full online sync also checks standalone Git forks
 * with known Git provenance. Legacy forks with ambiguous origins are not fetched automatically.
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
  const couldNotTell = (name: string, reason: string) =>
    warnings.push(`could not tell whether ${name} changed upstream since you forked it: ${reason}`);
  for (const name of Object.keys(forks)) if (!(name in loaded.root.forks)) delete forks[name];
  for (const [name, fork] of Object.entries(loaded.root.forks)) {
    if (nonGitFork(loaded, fork)) continue;
    let head: ForkHead;
    const source = forkGitSource(loaded, fork);
    if (source?.kind === "git") {
      const result = results.find((candidate) => candidate.id === source.id);
      if (!result?.to || result.status === "error") continue;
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
            },
          );
          const dir = join(now.dir, fork.path);
          confine(places, now.dir, dir, "read it as the fork's upstream");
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
        continue;
      try {
        const upstream = await forkUpstream(places, fork);
        head = {
          source: forkRepositoryLabel(fork.from),
          commit: upstream.commit,
          team: false,
          dir: async () => upstream.dir,
        };
      } catch {
        couldNotTell(name, "could not fetch or read the upstream skill");
        continue;
      }
    }
    const known = forks[name];
    if (
      known &&
      known.base === fork.base &&
      known.upstream === head.commit &&
      known.tree.startsWith(FORK_TREE_VERSION)
    )
      continue;
    let files: string[] = [];
    let tree = FORK_TREE_VERSION;
    let legacyTree: string | undefined;
    // Without a base, nothing is known to be in common, so every upstream file counts as changed.
    if (fork.base === undefined || !head.commit.startsWith(fork.base.toLowerCase()))
      try {
        const base = await forkBase(places, fork, name, head.team);
        const dir = await head.dir();
        const upstream = hashDir(places, dir);
        const modes = executables(places, dir);
        const modeChanges = changedModes(base ? executables(places, base) : [], modes);
        const contentChanges = changedFiles(base ? hashDir(places, base) : {}, upstream);
        files = [...new Set([...contentChanges, ...modeChanges])].sort();
        tree += sha256(JSON.stringify([upstream, modes]));
        if (base === undefined || modeChanges.length === 0)
          legacyTree = sha256(JSON.stringify(upstream));
      } catch {
        couldNotTell(name, "could not compare the upstream skill with the recorded base");
        continue;
      }
    forks[name] = {
      ...(fork.base === undefined ? {} : { base: fork.base }),
      upstream: head.commit,
      tree,
      files,
    };
    // Said once for each new upstream version of the skill, not on every sync.
    if (
      files.length > 0 &&
      (!known || known.base !== fork.base || (known.tree !== tree && known.tree !== legacyTree))
    )
      updates.push({ source: head.source, skill: name, files });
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
