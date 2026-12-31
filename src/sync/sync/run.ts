import { existsSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldToWatchdog } from "node:timers/promises";
import { type Places, placePaths } from "fleethosts/places";
import {
  type DesiredLink,
  errorText,
  nameKey,
  type TargetReport,
  type TreeSnapshot,
} from "../../io/index.ts";
import { adoptFileCopyEdits } from "../files.ts";
import {
  type AgentTarget,
  isVendoredKind,
  type Plan,
  type Source,
  type SyncHost,
} from "../plan.ts";
import type { Report } from "../report.ts";
import { claudePluginName } from "../../definitions/index.ts";
import {
  failedResult,
  prefetchClones,
  prefetchGitSources,
  prefetchIndexSources,
  prefetchNpmSources,
  type SourceResult,
  syncSource,
} from "../sources.ts";
import { type FileLink, sourceState, type State, StateFile } from "../state.ts";
import {
  adoptCopyEdits,
  checkStoreRecovery,
  retireStore,
  changesOf,
  checkpointSkillChanges,
} from "./records.ts";

export interface SyncOptions {
  /** Fetch only this source; the others are linked from what is already on disk. */
  only?: string;
  offline?: boolean;
  dryRun?: boolean;
  copy?: boolean;
  /** Apply review-mode updates of this source (`update <source>`). */
  apply?: string;
  previewSkills?: {
    omit: (dir: string) => boolean;
    inspectConfirmed?: (links: readonly DesiredLink[], pendingCopyEdits: boolean) => void;
  };
  /** Apply init's deferred backups against live discovery; returns whether any directory moved. */
  initBackups?: (
    results: readonly SourceResult[],
    carriedFiles: readonly [path: string, link: FileLink][],
    agents: readonly string[],
  ) => boolean;
}

/** Agents that skip a skill whose SKILL.md is a symlink, found by running them. */
export const SKIP_LINKED_SKILL_MD: Record<string, string> = { codex: "Codex", cursor: "Cursor" };

/** What a run holds before its plan is loaded; the watchdog and the final cleanup read it too. */
export interface Session {
  places: Places;
  host: SyncHost;
  options: SyncOptions;
  signal: AbortSignal;
  startedAt: string;
  dryRun: boolean;
  offline: boolean;
  warnings: string[];
  /** Where fetched sources are cached: a scratch folder in a dry run. */
  cacheDir: string;
  /** What the sync is doing, for the message that says why the watchdog stopped it. */
  doing: string;
  prefetch?: ReturnType<typeof prefetchGitSources>;
  prefetchNpm?: ReturnType<typeof prefetchNpmSources>;
  prefetchClone?: ReturnType<typeof prefetchClones>;
  prefetchIndex?: ReturnType<typeof prefetchIndexSources>;
}

/** The state of one sync run, which its phases read and fill in. */
export interface Run extends Session {
  loaded: Plan;
  /** What the report's `manifest` says. */
  manifest: string;
  stateFile: StateFile;
  state: State;
  targets: AgentTarget[];
  agents: string[];
  adoptionErrors: string[];
  previewLimitations: string[];
  backupRoot: string;
  results: SourceResult[];
  /** Skills of sources the manifest no longer declares but that stay linked as last synced. */
  carried: DesiredLink[];
  /** Sources whose files stay linked as last synced. */
  keepFiles: Set<string>;
  winners: Map<string, DesiredLink>;
  byKey: Map<string, DesiredLink>;
  retainedRemovals: Set<DesiredLink>;
  shadowed: Report["shadowed"];
  targetReports: TargetReport[];
  /** Unchanged target copy snapshots captured by `adoptEdits`, reused by `linkSkills`. */
  copySnapshots?: Map<string, TreeSnapshot>;
}

/** Skills linked last time, by source: what a source that fails, or can't be read, keeps. */
function lastLinked(state: State, id: string) {
  return Object.entries(state.skills)
    .filter(([, record]) => record.source === id && existsSync(record.dir))
    .map(([name, record]) => ({ name, dir: record.dir }));
}

/** Moves the edits made in skill and file copies into their sources. Returns whether any is pending. */
export function adoptEdits(run: Run): boolean {
  const copySnapshots = run.options.initBackups ? undefined : new Map<string, TreeSnapshot>();
  // Before the sources look for local edits, so they find the ones made in a copy.
  const adoptedSkillEdits = adoptCopyEdits(
    run.places,
    run.targets.map((target) => target.dir),
    run.dryRun,
    run.adoptionErrors,
    run.previewLimitations,
    copySnapshots,
  );
  run.copySnapshots = copySnapshots;
  const adoptedFileEdits = adoptFileCopyEdits(run.state, run.dryRun);
  run.warnings.push(...adoptedSkillEdits, ...adoptedFileEdits);
  if (run.dryRun) run.previewLimitations.push(...adoptedFileEdits);
  return run.previewLimitations.length > 0;
}

const fetchedNow = (run: Run, source: Source) =>
  !run.offline && (run.options.only === undefined || run.options.only === source.id);

/** Why a source is left alone until an interrupted merge in its store is finished. */
function recoveryError(run: Run, source: Source): string | undefined {
  try {
    checkStoreRecovery(run.places, source.id, run.host.command);
    return undefined;
  } catch (error) {
    return errorText(error);
  }
}

/** A source that changed kind from a vendored one to a linked one drops its vendored copies. */
function retireOnKindChange(run: Run, source: Source) {
  const before = run.state.sources[source.id];
  if (!before || !isVendoredKind(before.kind) || isVendoredKind(source.kind)) return;
  // Linked in place now: the vendored copies go, and edited ones are kept in the backup.
  const why = `${source.id} is a ${source.kind === "clone" ? "working clone" : "local folder"} now`;
  if (run.dryRun) run.warnings.push(`${why}; sync removes its vendored copies`);
  else
    try {
      run.warnings.push(...retireStore(run.places, source.id, run.state, run.backupRoot, why));
    } catch (error) {
      run.warnings.push(`${why}, but its vendored copies stay: ${errorText(error)}`);
    }
}

async function fetchSource(
  run: Run,
  source: Source,
  prefetch: NonNullable<Run["prefetch"]>,
  prefetchNpm: NonNullable<Run["prefetchNpm"]>,
): Promise<SourceResult> {
  const ctx = {
    places: run.places,
    signal: run.signal,
    kinds: run.host.kinds,
    offline: !fetchedNow(run, source),
    offlineRequested: run.offline,
    dryRun: run.dryRun,
    apply: run.options.apply === source.id,
    cacheDir: run.cacheDir,
    fetchGit: prefetch.fetch,
    fetchNpm: prefetchNpm.fetch,
    cloneAhead: run.prefetchClone?.take,
    indexAhead: run.prefetchIndex?.take,
    storeDir: placePaths(run.places).store(source.id),
    now: run.startedAt,
    fileLinks: run.state.links,
  };
  run.doing = `fetching ${source.id}`;
  try {
    return await syncSource(source, sourceState(run.state, source), ctx);
  } catch (error) {
    run.signal.throwIfAborted();
    return { ...failedResult(source, errorText(error)), skills: lastLinked(run.state, source.id) };
  }
}

/** Syncs every source of the plan, one after the other, saving state as each changes it. */
export async function syncSources(run: Run) {
  const prefetch = prefetchGitSources(
    run.places,
    run.loaded.sources.filter((source) => fetchedNow(run, source)),
    run.cacheDir,
    run.dryRun,
    run.state,
    () => run.prefetchClone?.drain(),
  );
  run.prefetch = prefetch;
  const prefetchNpm = prefetchNpmSources(
    run.places,
    run.loaded.sources
      .filter((source) => source.kind === "npm")
      .filter((source) => fetchedNow(run, source) && recoveryError(run, source) === undefined),
    run.cacheDir,
    run.signal,
  );
  run.prefetchNpm = prefetchNpm;
  if (!run.dryRun)
    run.prefetchClone = prefetchClones(
      run.places,
      run.loaded.sources,
      () => prefetch.drain(),
      (source) => fetchedNow(run, source) && recoveryError(run, source) === undefined,
    );
  run.prefetchIndex = prefetchIndexSources(
    run.places,
    run.loaded.sources
      .filter((source) => source.kind === "index")
      .filter((source) => fetchedNow(run, source) && recoveryError(run, source) === undefined),
    run.state,
    run.signal,
  );
  // Edits adopted from file copies and the host's notes are in the state before any source is.
  if (!run.dryRun) run.stateFile.checkpoint();
  for (const source of run.loaded.sources) {
    await yieldToWatchdog();
    run.signal.throwIfAborted();
    const recovery = recoveryError(run, source);
    if (recovery !== undefined) {
      run.results.push({
        ...failedResult(source, recovery),
        skills: lastLinked(run.state, source.id),
      });
      continue;
    }
    retireOnKindChange(run, source);
    const result = await fetchSource(run, source, prefetch, prefetchNpm);
    run.results.push(result);
    // Saved as each changed source is done: a sync stopped later (its time limit, a kill) leaves
    // no copy in the store at a version state.json does not record. Its changes stay due to the
    // hooks until they run, so a sync stopped first leaves them to the next.
    if (!run.dryRun) {
      checkpointSkillChanges(run.state, result, run.startedAt);
      const changes = changesOf(result);
      if (run.loaded.root.hooks.length > 0 && changes.length > 0)
        run.state.hooksDue = [...new Set([...(run.state.hooksDue ?? []), ...changes])];
      run.stateFile.checkpoint(source.id);
    }
    run.signal.throwIfAborted();
  }
}

/** Retires, or keeps as last synced, the sources in the state that the manifest no longer declares. */
export function carryMissingSources(run: Run) {
  const missing = Object.keys(run.state.sources).filter(
    (id) => !run.loaded.sources.some((source) => source.id === id),
  );
  if (missing.length > 0 && run.loaded.failed?.length) {
    // An extended manifest did not load, so these may still be declared there: keep them.
    for (const id of missing) {
      run.keepFiles.add(id);
      for (const skill of lastLinked(run.state, id))
        run.carried.push({ name: skill.name, target: skill.dir, source: id });
    }
    run.warnings.push(
      `kept ${missing.join(", ")} as last synced, because ${run.loaded.failed.join(", ")} did not load`,
    );
  } else {
    for (const id of missing)
      try {
        checkStoreRecovery(run.places, id, run.host.command);
        if (!run.dryRun)
          run.warnings.push(
            ...retireStore(
              run.places,
              id,
              run.state,
              run.backupRoot,
              `${id} is no longer in the manifest`,
            ),
          );
      } catch (error) {
        run.keepFiles.add(id);
        for (const skill of lastLinked(run.state, id))
          run.carried.push({ name: skill.name, target: skill.dir, source: id });
        run.warnings.push(
          `${id} is no longer in the manifest, but its store stays: ${errorText(error)}`,
        );
      }
  }
}

export const previewOf = (run: Run) => (run.dryRun ? run.options.previewSkills : undefined);

/**
 * First source with a name wins; later ones are shadowed. Names that differ only by case or
 * Unicode normalization count as one, since macOS and Windows keep them in one folder.
 */
export function chooseWinners(run: Run) {
  const preview = previewOf(run);
  const moved =
    !run.dryRun &&
    run.options.initBackups?.(
      run.results,
      Object.entries(run.state.links ?? {}).filter(
        ([, { source }]) =>
          run.keepFiles.has(source) || run.results.some((r) => r.id === source && r.error),
      ),
      run.agents,
    );
  if (moved) {
    for (const result of run.results) {
      result.skills = result.skills.filter(({ dir }) => existsSync(join(dir, "SKILL.md")));
      result.files = result.files.filter(({ file }) => existsSync(file));
    }
  }
  for (const result of run.results) {
    for (const skill of result.skills) {
      if (preview?.omit(skill.dir)) continue;
      // ~/.claude/skills/<program> is the plugin that carries Claude Code's hooks (entrysync.ts).
      if (
        run.host.kinds["claude-code"]?.agentHooks?.style === "plugin" &&
        nameKey(skill.name) === nameKey(claudePluginName(run.places))
      ) {
        run.warnings.push(
          `${result.id}: the skill ${skill.name} is not linked: ${run.places.program} keeps that name for the plugin that carries Claude Code's hooks`,
        );
        continue;
      }
      const winner = run.byKey.get(nameKey(skill.name));
      if (winner) {
        if (winner.source !== result.id)
          run.shadowed.push({ skill: skill.name, winner: winner.source, loser: result.id });
        continue;
      }
      const link: DesiredLink = {
        name: skill.name,
        target: skill.dir,
        source: result.id,
        ...(skill.root ? { root: skill.root } : {}),
      };
      run.winners.set(skill.name, link);
      run.byKey.set(nameKey(skill.name), link);
      if (skill.retainedRemoval) run.retainedRemovals.add(link);
    }
  }
  for (const link of run.carried)
    if (
      !preview?.omit(link.target) &&
      (!moved || existsSync(join(link.target, "SKILL.md"))) &&
      !run.byKey.has(nameKey(link.name))
    ) {
      run.winners.set(link.name, link);
      run.byKey.set(nameKey(link.name), link);
    }
}

export const sourceWon = (run: Run, result: SourceResult, skill: string) =>
  run.winners.get(skill)?.source === result.id;
