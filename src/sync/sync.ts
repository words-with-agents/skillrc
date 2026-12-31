import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withExecSignal } from "fleethosts/exec";
import { type Places, placePaths, envName } from "fleethosts/places";
import {
  type DesiredLink,
  isRunning,
  jsonTempWriter,
  LOCK_MAX_AGE_MS,
  LockHeldError,
  lockText,
  lstat,
  readLock,
  takeLock,
  tempOwner,
  UserError,
} from "../io/index.ts";
import { checkForks } from "./edits.ts";
import { syncEntries } from "./entrysync.ts";
import { linkFiles } from "./files.ts";
import type { SyncHost } from "./plan.ts";
import type { Report } from "./report.ts";
import { loadState, StateFile } from "./state.ts";
import {
  type SyncOptions,
  type Session,
  type Run,
  adoptEdits,
  syncSources,
  carryMissingSources,
  chooseWinners,
} from "./sync/run.ts";
import { linkSkills, warnLinkedSkillMd, notePreviewLimits } from "./sync/link.ts";
import {
  carryOver,
  buildReport,
  holdConflicts,
  recordAndRunHooks,
  publishReport,
} from "./sync/report.ts";

/** Whether this process holds the sync lock for a command, which the sync it runs then shares. */
const commandLocks = new AsyncLocalStorage<Map<string, { active: boolean; syncing: boolean }>>();

const activeLocks = new Map<string, string>();

function lockPath(places: Places): string {
  const dir = dirname(placePaths(places).lock());
  mkdirSync(dir, { recursive: true });
  return placePaths({ ...places, state: realpathSync.native(dir) }).lock();
}

function acquireSyncLock(places: Places): ReturnType<typeof acquireLock> {
  const file = lockPath(places);
  const owner = commandLocks.getStore()?.get(file);
  if (!owner?.active || owner.syncing) return acquireLock(places, file);
  owner.syncing = true;
  return {
    release: () => {
      owner.syncing = false;
    },
  };
}

/**
 * Takes the sync lock atomically; a stale lock is moved aside first. Returns the release and a
 * note. A sync that a command holding the lock runs (`merge`, `fork`, `remove`) runs under it.
 */
function acquireLock(
  places: Places,
  file: string,
  command = "sync",
): { release: () => void; note?: string } {
  const running = activeLocks.get(file);
  if (running) throw new LockHeldError(places, process.pid, undefined, running);
  const mine = lockText(command);
  const note = takeLock(places, file, mine);
  activeLocks.set(file, command);
  const release = () => {
    try {
      if (readLock(file)?.text === mine) rmSync(file, { force: true });
    } finally {
      activeLocks.delete(file);
    }
  };
  return { release, note };
}

/** How long a command waits for a running sync to let go of the lock; `<PROGRAM>_LOCK_WAIT_MS`
 * sets it, for tests.
 */
function lockWaitMs(places: Places): number {
  const raw = process.env[envName(places, "LOCK_WAIT_MS")];
  const set = Number(raw);
  return set >= 0 && raw ? set : 10_000;
}

/**
 * Runs `work`, a command that changes state.json or the store (`merge`, `fork`, `adopt`, `remove`),
 * under the sync lock, so a sync never writes back a state.json it read before the command changed
 * it. A running sync is waited for a few seconds; after that the command stops and says to try again.
 */
export async function withSyncLock<T>(
  places: Places,
  command: string,
  work: () => Promise<T>,
): Promise<T> {
  const path = lockPath(places);
  const inherited = commandLocks.getStore();
  if (inherited?.get(path)?.active) return work();
  const deadline = performance.now() + lockWaitMs(places);
  let lock: ReturnType<typeof acquireLock>;
  for (;;) {
    try {
      lock = acquireLock(places, path, command);
      break;
    } catch (error) {
      if (!(error instanceof LockHeldError)) throw error;
      const remaining = deadline - performance.now();
      if (remaining > 0) {
        await new Promise((done) => setTimeout(done, Math.min(250, Math.ceil(remaining))));
        if (performance.now() <= deadline) continue;
      }
      throw new UserError(`${error.message}; try again when it finishes`);
    }
  }
  const owner = { active: true, syncing: false };
  const locks = new Map(inherited);
  locks.set(path, owner);
  try {
    return await commandLocks.run(locks, work);
  } finally {
    owner.active = false;
    lock.release();
  }
}

/** A write of state.json takes well under this, so a temp file this old is no write in progress. */
const JSON_TEMP_MAX_AGE_MS = 60 * 60_000;

/**
 * Deletes the temporary files a killed sync left while it wrote state.json or last-run.json
 * (`writeJson`). Other commands write state.json without the lock, and other machines or
 * containers may share this folder, so a file goes when this host and pid namespace wrote it and
 * its process is gone, or when it is older than any write takes: its pid may be reused, or name a
 * process elsewhere.
 */
export function sweepJsonTemps(dir: string) {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // No folder, nothing to sweep.
    return;
  }
  for (const name of names) {
    if (!/^(?:state|last-run)\.json\..*\.tmp$/.test(name)) continue;
    const file = join(dir, name);
    const age = Date.now() - (lstat(file)?.mtimeMs ?? Date.now());
    const writer = jsonTempWriter(name);
    const mine = writer?.owner === tempOwner();
    if ((mine && !isRunning(writer.pid)) || age > JSON_TEMP_MAX_AGE_MS)
      rmSync(file, { force: true });
  }
}

/**
 * The longest a whole sync may take: well under `LOCK_MAX_AGE_MS`, so a lock this old is never a
 * live sync's. `<PROGRAM>_SYNC_TIMEOUT_MS` sets it, for tests.
 */
function syncTimeoutMs(places: Places): number {
  const set = Number(process.env[envName(places, "SYNC_TIMEOUT_MS")]);
  return set > 0 && set < LOCK_MAX_AGE_MS ? set : 60 * 60_000;
}

/**
 * Syncs the plan `host` loads: fetches its sources, links their skills and files into each agent,
 * merges their MCP servers and hooks, runs the plan's hooks and writes the report.
 */
export async function sync(
  places: Places,
  host: SyncHost,
  options: SyncOptions = {},
): Promise<Report> {
  const controller = new AbortController();
  return withExecSignal(controller.signal, (settled) =>
    runSync(places, host, options, controller, settled),
  );
}

async function runSync(
  places: Places,
  host: SyncHost,
  options: SyncOptions,
  controller: AbortController,
  settled: () => Promise<void>,
): Promise<Report> {
  const startedAt = new Date().toISOString();
  const dryRun = options.dryRun ?? false;
  const offline = options.offline ?? false;
  // A dry run fetches into a scratch cache, so the real one never moves past what was synced.
  // Offline it fetches nothing, so it reads the real cache: a scratch one would be empty.
  const scratch =
    dryRun && !offline ? mkdtempSync(join(tmpdir(), `${places.program}-dry-`)) : undefined;
  const lock = dryRun ? { release: () => {} } : acquireSyncLock(places);
  const session: Session = {
    places,
    host,
    options,
    signal: controller.signal,
    startedAt,
    dryRun,
    offline,
    warnings: lock.note ? [lock.note] : [],
    cacheDir: scratch ?? placePaths(places).cache(),
    // Every download and command has its own timeout; this bounds the whole run, so a sync stuck
    // anyway lets go of the lock and says so, and the next timer run starts over.
    doing: "loading the manifest",
  };
  const limit = syncTimeoutMs(places);
  const { signal } = session;
  const cleanUp = () => {
    lock.release();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  };
  const watchdog = setTimeout(() => {
    controller.abort(
      new UserError(
        `the sync was stopped after ${limit >= 60_000 ? `${Math.round(limit / 60_000)} minutes` : `${limit / 1000} s`} while ${session.doing}`,
      ),
    );
  }, limit);
  try {
    if (!dryRun) sweepJsonTemps(places.state);
    const { plan: loaded, name } = await host.load({
      offline,
      dryRun,
      signal,
      ...(scratch ? { cacheRoot: join(scratch, "manifests") } : {}),
      ...(options.only === undefined ? {} : { only: options.only }),
      warnings: session.warnings,
    });
    signal.throwIfAborted();
    const stateFile = new StateFile(
      places,
      loadState(places, { warnings: session.warnings, backupInvalid: !dryRun }),
    );
    if (!dryRun) session.warnings.push(...(host.notes?.(loaded, stateFile.state) ?? []));
    const targets = await host.targets(loaded.root.agents, signal);
    signal.throwIfAborted();
    const run: Run = Object.assign(session, {
      loaded,
      manifest: name,
      stateFile,
      state: stateFile.state,
      targets,
      agents: targets.flatMap((target) => target.agents),
      adoptionErrors: [],
      previewLimitations: [],
      backupRoot: join(placePaths(places).backup(), startedAt.replace(/[:.]/g, "-")),
      results: [],
      carried: [],
      keepFiles: new Set<string>(),
      winners: new Map<string, DesiredLink>(),
      byKey: new Map<string, DesiredLink>(),
      retainedRemovals: new Set<DesiredLink>(),
      shadowed: [],
      targetReports: [],
    });
    const pendingCopyEdits = adoptEdits(run);
    await syncSources(run);
    carryMissingSources(run);
    chooseWinners(run);
    const publishedAt = await linkSkills(run, pendingCopyEdits);
    run.doing = "linking files into agent folders";
    const fileLinks = linkFiles(run.places, run.host.kinds, run.results, run.agents, run.state, {
      copy: run.options.copy,
      dryRun: run.dryRun,
      keep: run.keepFiles,
      project: dirname(run.loaded.root.file),
    });
    run.doing = "merging MCP servers and hooks into agent configs";
    const rootSources = new Set(run.loaded.root.sources.map((source) => source.id));
    const entries = syncEntries(
      run.places,
      run.host.kinds,
      run.results.filter((source) => rootSources.has(source.id)),
      run.targets.flatMap((target) => target.agents),
      run.state,
      { dryRun: run.dryRun },
    );
    warnLinkedSkillMd(run);
    // Upstream changes to forks, said once; and a fork shadowing its source is what forking meant.
    const forks =
      run.dryRun || run.offline
        ? { updates: [], warnings: [] }
        : await checkForks(
            run.places,
            run.loaded,
            run.results,
            run.state,
            placePaths(run.places).cache(),
            run.options.only === undefined,
          );
    run.signal.throwIfAborted();
    notePreviewLimits(run);
    const report = await buildReport(run, fileLinks, entries, forks);
    run.signal.throwIfAborted();
    if (run.options.only) carryOver(run.places, report, run.options.only);
    holdConflicts(run, report);
    if (!run.dryRun) await recordAndRunHooks(run, report, publishedAt);
    report.ok = report.errors.length === 0;
    report.finishedAt = new Date().toISOString();
    if (!run.dryRun) await publishReport(run, report);
    return report;
  } catch (error) {
    signal.throwIfAborted();
    controller.abort(error);
    throw error;
  } finally {
    clearTimeout(watchdog);
    try {
      await Promise.all([
        session.prefetch?.finish(),
        session.prefetchNpm?.finish(),
        session.prefetchClone?.finish(),
        session.prefetchIndex?.finish(),
      ]);
    } finally {
      await settled();
      cleanUp();
    }
  }
}

export type { SyncOptions } from "./sync/run.ts";
