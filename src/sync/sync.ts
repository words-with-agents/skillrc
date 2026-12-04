import { AsyncLocalStorage } from "node:async_hooks";
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import { setImmediate as yieldToWatchdog } from "node:timers/promises";
import { resolveSource } from "skills";
import { exec, withExecSignal } from "fleethosts/exec";
import { type Places, placePaths, envName } from "fleethosts/places";
import {
  changedFiles,
  type DesiredLink,
  dict,
  errorMessage,
  errorText,
  globFilter,
  GlobWorkLimitError,
  type Hashes,
  hashDir,
  inside,
  isErrno,
  isRecord,
  isRunning,
  jsonTempWriter,
  linkOnPath,
  linkTarget,
  linkTargetDir,
  LOCK_MAX_AGE_MS,
  LockHeldError,
  lockText,
  lstat,
  recordFile,
  moveDir,
  nameKey,
  readJsonOrNothing,
  readLock,
  readTargetManifest,
  recoverRenames,
  resolvedHashes,
  samePath,
  sameTree,
  splitHookPattern,
  takeLock,
  type TargetReport,
  tempOwner,
  UserError,
  writeJson,
  tildify,
} from "../io/index.ts";
import { activeMergeRecovery, checkForks, unresolvedFiles } from "./edits.ts";
import { syncEntries } from "./entrysync.ts";
import { adoptFileCopyEdits, itemId, itemName, itemPath, linkFiles, parseItemId } from "./files.ts";
import {
  type AgentTarget,
  isVendoredKind,
  ITEM_KINDS,
  type Plan,
  type Source,
  type SyncHost,
} from "./plan.ts";
import type { HookRun, Report } from "./report.ts";
import { claudePluginName } from "../definitions/index.ts";
import {
  failedResult,
  prefetchGitSources,
  type SourceResult,
  sourceFiles,
  syncSource,
} from "./sources.ts";
import type { SkillRecord } from "./skill-record.ts";
import { type FileLink, loadState, sourceState, type State, StateFile } from "./state.ts";

class PartialPruneError extends Error {
  constructor(aside: string, cause: unknown) {
    super(
      `incomplete cleanup: what is left is in ${tildify(aside)}, and the next sync finishes removing it (${errorText(cause)})`,
    );
  }
}

/**
 * Deletes the copy at `path` while it still hashes to `hashes`, and says whether it did. The copy
 * is renamed aside whole first, so a folder that refuses leaves it as it was, and a copy that
 * cannot be deleted goes back under its name, where its record still finds it. `staging` gets the
 * name of the folder the copy moves into before it moves, so a run that is stopped halfway leaves
 * a record of where the copy went.
 */
function removeFormerCopy(
  places: Places,
  path: string,
  hashes: Hashes,
  staging: (folder: string) => void,
): boolean {
  // A new folder of its own beside the copy: its name is short, whatever the copy's is, and
  // nothing else can be in it.
  const work = mkdtempSync(join(dirname(path), ".pruning-"));
  const aside = join(work, "copy");
  let intactEntries: string[] | undefined;
  try {
    staging(basename(work));
    renameSync(path, aside);
    const entries = new Map();
    const same = sameTree(hashDir(places, aside, entries), hashes);
    if (same) {
      intactEntries = [...entries.keys()];
      rmSync(aside, { recursive: true, force: true });
    } else renameSync(aside, path);
    return same;
  } catch (error) {
    if (lstat(aside)) {
      try {
        const entries = new Map();
        const intact =
          intactEntries === undefined ||
          (sameTree(hashDir(places, aside, entries), hashes) &&
            entries.size === intactEntries.length &&
            intactEntries.every((entry) => entries.has(entry)));
        if (!intact || lstat(path)) throw error;
        renameSync(aside, path);
      } catch {
        throw new PartialPruneError(aside, error);
      }
    }
    throw error;
  } finally {
    // A copy that could not go back stays in it.
    removeEmptyDir(work);
  }
}

/** Removes `dir` only while it is empty, so whatever a failed cleanup left in it stays. */
function removeEmptyDir(dir: string) {
  try {
    rmdirSync(dir);
  } catch {
    // Not empty (or already gone): there is nothing to clean up.
  }
}

/** Throws what a removal in `dir` would: a dry run removes nothing, so it asks the folder instead. */
const wouldWrite = (dir: string) => accessSync(dir, constants.W_OK | constants.X_OK);

/** Throws what removing the folder `tree` would: each folder in it has to let its entries go. */
function wouldRemove(tree: string, willRename = false) {
  wouldWrite(dirname(tree));
  const walk = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (entries.length > 0 || (willRename && dir === tree)) wouldWrite(dir);
    for (const entry of entries) if (entry.isDirectory()) walk(join(dir, entry.name));
  };
  walk(tree);
}

/**
 * Removes the links the program made in a folder it no longer links into, except the ones `keep`
 * names, and leaves whatever changed since it made them.
 */
async function pruneFormerTarget(
  places: Places,
  dir: string,
  keep: (name: string) => Promise<boolean>,
  dryRun: boolean,
): Promise<TargetReport> {
  const report: TargetReport = {
    dir,
    former: true,
    created: [],
    replaced: [],
    removed: [],
    foreign: [],
    warnings: [],
    errors: [],
  };
  const file = join(dir, recordFile(places));
  try {
    const manifest = readTargetManifest(places, dir, report.warnings);
    if (!dryRun) recoverRenames(dir, new Set(Object.keys(manifest.links)));
    const changed = (path: string) =>
      `${tildify(path)} changed since ${places.program} made it, so it is not removed`;
    let forgot = false;
    for (const [name, record] of Object.entries(manifest.links)) {
      const path = join(dir, name);
      let stagedNow = false;
      try {
        const kept = await keep(name);
        if (kept && !record.pruneAside) continue;
        // A removal an earlier run started: the record names the folder the copy moved into.
        if (record.pruneAside) {
          const work = join(dir, record.pruneAside);
          const aside = join(work, "copy");
          if (lstat(aside)) {
            const left = hashDir(places, aside);
            const hashes = record.hashes ?? {};
            const onlyRecorded = Object.entries(left).every(([f, hash]) => hashes[f] === hash);
            const whole = Object.keys(hashes).every((f) => f in left);
            if (kept && (!whole || lstat(path))) {
              // The copy is what the agent falls back on, and it cannot go back as it was.
              report.errors.push(
                `${tildify(aside)}: incomplete cleanup, and ${name} is still needed in ${tildify(dir)}; ${whole ? `move it back to ${tildify(path)}` : "check the remaining files"}`,
              );
              continue;
            }
            if (!kept && onlyRecorded) {
              // Only files the program made are left, so the removal is finished. Whatever has
              // the name by now was put there since, and stays.
              // A dry run counts the record write too, so it fails where the run would.
              if (dryRun) wouldRemove(aside);
              else {
                rmSync(aside, { recursive: true, force: true });
                removeEmptyDir(work);
                delete manifest.links[name];
              }
              forgot = true;
              report.removed.push(name);
              continue;
            }
            if (lstat(path)) {
              report.errors.push(
                `${tildify(aside)}: incomplete cleanup, and ${tildify(path)} is in the way of putting it back; check and remove the remaining files`,
              );
              continue;
            } else if (dryRun) {
              if (!kept) report.warnings.push(changed(aside));
              continue;
            } else renameSync(aside, path);
          }
          if (!dryRun) {
            removeEmptyDir(work);
            delete record.pruneAside;
          }
          forgot = true;
        }
        if (kept) continue;
        const current = lstat(path);
        if (current?.isSymbolicLink() && samePath(linkTarget(path), record.target)) {
          if (dryRun) wouldWrite(dir);
          else {
            try {
              unlinkSync(path);
            } catch (error) {
              if (!isErrno(error, "EPERM", "EISDIR")) throw error;
              rmdirSync(path);
            }
          }
          report.removed.push(name);
        } else if (
          current?.isDirectory() &&
          record.kind === "copy" &&
          record.hashes &&
          sameTree(hashDir(places, path), record.hashes)
        ) {
          // Renamed aside whole before anything in it goes: a folder that refuses keeps the copy.
          // The record says where it goes first, so a run stopped halfway is finished by the next.
          const staging = (folder: string) => {
            const links = { ...manifest.links, [name]: { ...record, pruneAside: folder } };
            writeJson(file, { ...manifest, links });
            record.pruneAside = folder;
            stagedNow = true;
          };
          if (dryRun) wouldRemove(path, true);
          else if (!removeFormerCopy(places, path, record.hashes, staging)) {
            report.warnings.push(changed(path));
            delete manifest.links[name];
            forgot = true;
            continue;
          }
          report.removed.push(name);
        } else if (current) {
          report.warnings.push(changed(path));
        }
        delete manifest.links[name];
        forgot = true;
      } catch (error) {
        // The copy is back under its name unless the cleanup is incomplete.
        if (stagedNow && !(error instanceof PartialPruneError)) {
          delete record.pruneAside;
          forgot = true;
        }
        report.errors.push(`${tildify(path)}: ${errorText(error)}`);
      }
    }
    if (dryRun) {
      if (forgot) wouldWrite(dir);
    } else {
      if (Object.keys(manifest.links).length === 0) rmSync(file, { force: true });
      else if (forgot) writeJson(file, manifest);
    }
  } catch (error) {
    report.errors.push(`${tildify(file)}: ${errorText(error)}`);
  }
  return report;
}

/** Follow each component: realpath alone hides former entries reached via intermediate links. */
function independentSkill(path: string, former: ReadonlySet<string>): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    const windows = process.platform === "win32";
    const separator = windows ? /[\\/]/ : "/";
    let parent = parse(path).root;
    let parts = path.slice(parent.length).split(separator);
    let links = 0;
    for (let part = parts.shift(); part !== undefined; part = parts.shift()) {
      if (!part || part === ".") continue;
      if (part === "..") {
        parent = dirname(parent);
        continue;
      }
      const entry = join(parent, part);
      if (former.has(windows ? parent.toLowerCase() : parent)) return false;
      if (!lstat(entry)?.isSymbolicLink()) {
        parent = realpathSync.native(entry);
        continue;
      }
      if (++links > 40) return false;
      const link = readlinkSync(entry);
      const dest = windows
        ? link.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "")
        : link;
      const { root } = parse(dest);
      if (root) parent = resolve(parent, root);
      parts = [...dest.slice(root.length).split(separator), ...parts];
    }
    return true;
  } catch {
    // A path that cannot be resolved cannot be read by an agent either.
    return false;
  }
}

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
const SKIP_LINKED_SKILL_MD: Record<string, string> = { codex: "Codex", cursor: "Cursor" };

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
  const deadline = Date.now() + lockWaitMs(places);
  let lock: ReturnType<typeof acquireLock>;
  for (;;) {
    try {
      lock = acquireLock(places, path, command);
      break;
    } catch (error) {
      if (!(error instanceof LockHeldError) || Date.now() >= deadline) {
        if (error instanceof LockHeldError)
          throw new UserError(`${error.message}; try again when it finishes`);
        throw error;
      }
      await new Promise((done) => setTimeout(done, 250));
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

/** Hooks run while the sync holds its lock, so a stuck one is stopped after this long. */
const HOOK_TIMEOUT_MS = 5 * 60_000;

/**
 * One warning for each hook pattern that matches no file of the sources it names, so a hook that
 * can never run is not silent. Changed paths start at the root of the source's repository.
 */
async function unmatchedHooks(
  places: Places,
  loaded: Plan,
  results: SourceResult[],
): Promise<string[]> {
  const warnings: string[] = [];
  const sources = new Map(loaded.sources.map((source) => [source.id, source]));
  const files = new Map<string, Promise<string[]>>();
  const filesOf = (source: Source, result: SourceResult) => {
    let list = files.get(result.id);
    if (!list) {
      list = sourceFiles(places, source, result);
      files.set(result.id, list);
    }
    return list;
  };
  for (const hook of loaded.root.hooks)
    for (const pattern of hook.on) {
      await yieldToWatchdog();
      const { id, glob } = splitHookPattern(pattern);
      const named = results.flatMap((result) => {
        const source = sources.get(result.id);
        const fetched = (id === "*" || result.id === id) && !result.error;
        return source && fetched && result.skills.length > 0 ? [{ source, result }] : [];
      });
      if (id !== "*" && !results.some((result) => result.id === id)) {
        if (!loaded.failed?.length)
          warnings.push(`hook ${hook.name}: "${pattern}" names no source "${id}"`);
        continue;
      }
      let example: string | undefined;
      let matched = named.length === 0;
      const matches = globFilter(glob, `hook ${hook.name}: glob`);
      try {
        for (const { source, result } of named) {
          const list = await filesOf(source, result);
          if (list.some(matches)) matched = true;
          example ??= list.find((file) => /(^|\/)SKILL\.md$/.test(file)) ?? list[0];
          if (matched) break;
        }
      } catch (error) {
        if (!(error instanceof GlobWorkLimitError)) throw error;
        warnings.push(`${error.message} (checking source files)`);
        continue;
      }
      if (!matched && example)
        warnings.push(
          `hook ${hook.name}: "${pattern}" matches no file in ${id === "*" ? "any source" : id}, so it never runs; paths start at the root of the source, as in ${example}`,
        );
    }
  return warnings;
}

/**
 * `sync <source>` and `update <source>` read the other sources from disk only. What only a fetch
 * finds out, such as a working clone held back or waiting for review, or a source that failed, is
 * carried over from the last run for them, so `status` keeps showing it.
 */
type LastRun = Pick<Report, "sources"> & Partial<Pick<Report, "held" | "pending">>;

function carryOver(places: Places, report: Report, only: string) {
  const raw = readJsonOrNothing(placePaths(places).lastRun());
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.sources)) return;
  // last-run.json is a report this program wrote; the version and the sources list were checked.
  const last = raw as LastRun;
  for (const [i, entry] of report.sources.entries()) {
    if (entry.id === only || entry.status !== "offline") continue;
    const before = last.sources.find((source) => source.id === entry.id);
    if (!before || before.kind !== entry.kind) continue;
    if (before.status === "error" && before.error) {
      // Not fetched this time, so it is not known to work again.
      report.sources[i] = { ...entry, status: "error", error: before.error };
      report.errors.push(`${entry.id}: ${before.error}`);
      continue;
    }
    if (before.status !== "held" && before.status !== "review") continue;
    report.sources[i] = { ...entry, status: before.status, held: before.held };
    report.held.push(...(last.held ?? []).filter((held) => held.source === entry.id));
    for (const pending of last.pending ?? [])
      if (
        pending.source === entry.id &&
        !report.pending.some((now) => now.source === entry.id && now.skill === pending.skill)
      )
        report.pending.push(pending);
  }
}

/** Each `<source>:<file>` a result changed. */
const changesOf = (result: SourceResult) => result.changed.map((file) => `${result.id}:${file}`);

/**
 * Runs each hook whose `on` patterns match a changed `<source>:<file>` (a source id has no `:`);
 * the report JSON goes to stdin.
 */
async function runHooks(
  places: Places,
  host: SyncHost,
  loaded: Plan,
  due: readonly string[],
  report: Report,
): Promise<HookRun[]> {
  const changed = due.map((change) => {
    const at = change.indexOf(":");
    return { source: change.slice(0, at), file: change.slice(at + 1) };
  });
  const runs: HookRun[] = [];
  for (const hook of loaded.root.hooks) {
    if (changed.length === 0) break;
    await yieldToWatchdog();
    const filters = hook.on.map((pattern) => {
      const { id, glob } = splitHookPattern(pattern);
      return { id, matches: globFilter(glob, `hook ${hook.name}: glob`) };
    });
    let matched: string[];
    try {
      matched = changed
        .filter(({ source, file }) =>
          filters.some(({ id, matches }) => (id === "*" || id === source) && matches(file)),
        )
        .map(({ source, file }) => `${source}:${file}`);
    } catch (error) {
      if (!(error instanceof GlobWorkLimitError)) throw error;
      report.errors.push(error.message);
      continue;
    }
    if (matched.length === 0) continue;
    const env = host.hookEnv?.(hook, matched.join("\n"));
    const run = await exec(hook.run, [], {
      shell: true,
      input: JSON.stringify(report),
      env: {
        ...process.env,
        [envName(places, "HOOK")]: hook.name,
        [envName(places, "CHANGED")]: matched.join("\n"),
        ...env,
      },
      timeoutMs: HOOK_TIMEOUT_MS,
      maxOutput: 8000,
    });
    const output = `${run.stdout}${run.stderr}`;
    runs.push({
      name: hook.name,
      matched,
      code: run.code,
      output: run.timedOut
        ? `${output.slice(-7900)}\nstopped after ${HOOK_TIMEOUT_MS / 60_000} minutes`
        : output.slice(-8000),
    });
  }
  return runs;
}

/** The skill of the same source that `name` renames, when the two differ only in case or Unicode form. */
function renamedFrom(
  state: State,
  winners: ReadonlyMap<string, DesiredLink>,
  name: string,
): { from: string; record: SkillRecord } | undefined {
  if (state.skills[name]) return undefined;
  const found = Object.entries(state.skills).find(
    ([old, record]) =>
      !winners.has(old) &&
      nameKey(old) === nameKey(name) &&
      record.source === winners.get(name)?.source,
  );
  return found && { from: found[0], record: found[1] };
}

function latestTime(previous: string | undefined, next: string): string;
function latestTime(previous: string, next?: string): string;
function latestTime(previous?: string, next?: string): string | undefined;
function latestTime(previous?: string, next?: string): string | undefined {
  return previous === undefined || (next !== undefined && next > previous) ? next : previous;
}

function checkpointSkillChanges(state: State, result: SourceResult, now: string) {
  const all = result.changed.length > 0 && (result.kind === "clone" || result.kind === "local");
  if (!all && result.updated.length === 0 && result.added.length === 0) return;
  const changes = ((state.skillChanges ??= dict())[result.id] ??= { skills: dict() });
  if (all) changes.all = latestTime(changes.all, now);
  for (const name of [...result.updated, ...result.added])
    changes.skills[name] = latestTime(changes.skills[name], now);
}

function recordSkills(
  state: State,
  winners: Map<string, DesiredLink>,
  now: string,
  publishedAt: string,
) {
  let changed: string | undefined;
  for (const [name, link] of winners) {
    const record = state.skills[name];
    const changes = state.skillChanges?.[link.source];
    const touched = latestTime(changes?.skills[name], changes?.all);
    if (!record) {
      // Renamed only in case or Unicode form: the same skill, so it keeps when it arrived.
      const old = renamedFrom(state, winners, name);
      const changedAt = touched ?? now;
      const addedAt = old === undefined ? publishedAt : old.record.addedAt;
      state.skills[name] = { source: link.source, dir: link.target, addedAt, changedAt };
      changed = latestTime(changed, changedAt);
    } else if (record.source !== link.source || record.dir !== link.target || touched) {
      const changedAt =
        record.source === link.source && record.dir === link.target
          ? latestTime(record.changedAt, touched)
          : now;
      Object.assign(record, { source: link.source, dir: link.target, changedAt });
      changed = latestTime(changed, changedAt);
    }
  }
  for (const name of Object.keys(state.skills)) {
    if (winners.has(name)) continue;
    delete state.skills[name];
    changed = latestTime(changed, now);
  }
  delete state.skillChanges;
  if (changed !== undefined) state.lastChange = latestTime(state.lastChange, changed);
}

async function postToHub(
  hub: string,
  report: Report,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    const response = await fetch(hub, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    return response.ok ? undefined : `hub ${hub} answered ${response.status}`;
  } catch (error) {
    return `hub ${hub}: ${errorMessage(error)}`;
  }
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

/** What a run holds before its plan is loaded; the watchdog and the final cleanup read it too. */
interface Session {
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
}

/** The state of one sync run, which its phases read and fill in. */
interface Run extends Session {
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
}

/** Skills linked last time, by source: what a source that fails, or can't be read, keeps. */
function lastLinked(state: State, id: string) {
  return Object.entries(state.skills)
    .filter(([, record]) => record.source === id && existsSync(record.dir))
    .map(([name, record]) => ({ name, dir: record.dir }));
}

/** Moves the edits made in skill and file copies into their sources. Returns whether any is pending. */
function adoptEdits(run: Run): boolean {
  // Before the sources look for local edits, so they find the ones made in a copy.
  const adoptedSkillEdits = adoptCopyEdits(
    run.places,
    run.targets.map((target) => target.dir),
    run.dryRun,
    run.adoptionErrors,
    run.previewLimitations,
  );
  const adoptedFileEdits = adoptFileCopyEdits(run.state, run.dryRun);
  run.warnings.push(...adoptedSkillEdits, ...adoptedFileEdits);
  if (run.dryRun) run.previewLimitations.push(...adoptedFileEdits);
  return run.previewLimitations.length > 0;
}

const fetchedNow = (run: Run, source: Source) =>
  !run.offline && (run.options.only === undefined || run.options.only === source.id);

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

/** Fetches every source of the plan, one after the other, saving state as each is done. */
async function syncSources(run: Run) {
  const prefetch = prefetchGitSources(
    run.places,
    run.loaded.sources.filter((source) => fetchedNow(run, source)),
    run.cacheDir,
    run.dryRun,
  );
  run.prefetch = prefetch;
  for (const source of run.loaded.sources) {
    await yieldToWatchdog();
    run.signal.throwIfAborted();
    try {
      checkStoreRecovery(run.places, source.id, run.host.command);
    } catch (error) {
      run.results.push({
        ...failedResult(source, errorText(error)),
        skills: lastLinked(run.state, source.id),
      });
      continue;
    }
    retireOnKindChange(run, source);
    const result = await fetchSource(run, source, prefetch);
    run.results.push(result);
    // Saved as each source is done: a sync stopped later (its time limit, a kill) leaves no copy
    // in the store at a version state.json does not record. Its changes stay due to the hooks
    // until they run, so a sync stopped first leaves them to the next.
    if (!run.dryRun) {
      checkpointSkillChanges(run.state, result, run.startedAt);
      const changes = changesOf(result);
      if (run.loaded.root.hooks.length > 0 && changes.length > 0)
        run.state.hooksDue = [...new Set([...(run.state.hooksDue ?? []), ...changes])];
      run.stateFile.save();
    }
    run.signal.throwIfAborted();
  }
}

/** Retires, or keeps as last synced, the sources in the state that the manifest no longer declares. */
function carryMissingSources(run: Run) {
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

const previewOf = (run: Run) => (run.dryRun ? run.options.previewSkills : undefined);

/**
 * First source with a name wins; later ones are shadowed. Names that differ only by case or
 * Unicode normalization count as one, since macOS and Windows keep them in one folder.
 */
function chooseWinners(run: Run) {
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

/** What a dry run's preview hands its caller to confirm: the links the run would make. */
function inspectPreview(run: Run, desired: DesiredLink[], pendingCopyEdits: boolean) {
  const preview = previewOf(run);
  if (preview?.inspectConfirmed && pendingCopyEdits) {
    preview.inspectConfirmed([], true);
  } else if (preview?.inspectConfirmed) {
    const confirmed = new Set(
      run.results
        .filter(
          ({ status, previewLimitation }) =>
            status !== "error" && status !== "offline" && !previewLimitation,
        )
        .map(({ id }) => id),
    );
    preview.inspectConfirmed(
      desired.filter((link) => confirmed.has(link.source) && !run.retainedRemovals.has(link)),
      false,
    );
  }
}

/** One folder that can't be written must not stop the others. */
function linkInto(run: Run, dir: string, links: DesiredLink[]): TargetReport {
  try {
    return linkTargetDir(run.places, dir, links, { copy: run.options.copy, dryRun: run.dryRun });
  } catch (error) {
    return {
      dir,
      created: [],
      replaced: [],
      removed: [],
      foreign: [],
      warnings: [],
      errors: [`${tildify(dir)}: ${errorText(error)}`],
    };
  }
}

/** Links the winners into each agent folder and prunes the former ones. Returns when it linked. */
async function linkSkills(run: Run, pendingCopyEdits: boolean): Promise<string> {
  if (run.targets.length === 0)
    run.warnings.push(
      run.loaded.root.agents === "all"
        ? `no agent is installed here, so no skills were linked: "agents": "all" means every agent whose folder is in your home, such as ~/.claude for Claude Code. Install one, or name agents in the manifest (\`${run.places.program} agents\` lists the ids)`
        : "none of the manifest's agents has a global skills folder, so no skills were linked",
    );
  const desired = [...run.winners.values()];
  inspectPreview(run, desired, pendingCopyEdits);
  run.doing = "linking skills into agent folders";
  run.targetReports = run.targets.map((target) => linkInto(run, target.dir, desired));
  const publishedAt = new Date().toISOString();
  await pruneFormerTargets(run);
  return publishedAt;
}

/** Skills linked in place keep their SKILL.md as it is, and a link there is skipped by these. */
function warnLinkedSkillMd(run: Run) {
  const strict = Object.entries(SKIP_LINKED_SKILL_MD)
    .filter(([id]) => run.targets.some((target) => target.agents.includes(id)))
    .map(([, name]) => name);
  if (strict.length > 0 && !run.options.copy)
    for (const result of run.results) {
      if (result.kind !== "local" && result.kind !== "clone") continue;
      for (const skill of result.skills)
        if (
          run.winners.get(skill.name)?.source === result.id &&
          lstat(join(skill.dir, "SKILL.md"))?.isSymbolicLink()
        )
          run.warnings.push(
            `${result.id}: ${strict.join(" and ")} won't load ${skill.name}: its SKILL.md is a symlink (${tildify(join(skill.dir, "SKILL.md"))}); make it a regular file, or sync with --copy`,
          );
    }
}

const sourceWon = (run: Run, result: SourceResult, skill: string) =>
  run.winners.get(skill)?.source === result.id;

/** A dry run says what it could not model: the sources' own limits and the copies an update may refresh. */
function notePreviewLimits(run: Run) {
  if (run.dryRun)
    for (const { previewLimitation } of run.results)
      if (previewLimitation) run.previewLimitations.push(previewLimitation);
  if (run.dryRun && run.options.copy) {
    for (const result of run.results) {
      if (!isVendoredKind(result.kind)) continue;
      for (const skill of result.updated) {
        const copyMayBeRefreshed = run.targetReports.some(
          (target) =>
            !target.former &&
            !target.skipped &&
            !target.created.includes(skill) &&
            !target.replaced.includes(skill) &&
            !target.foreign.includes(skill),
        );
        if (copyMayBeRefreshed && sourceWon(run, result, skill))
          run.previewLimitations.push(
            `the incoming update to ${skill} (${result.id}) may refresh skill copies not listed under replacements`,
          );
      }
    }
  }
}

/** Follows links, so two spellings of one folder compare equal. */
function realDir(dir: string) {
  let path = dir;
  try {
    if (existsSync(dir)) path = realpathSync.native(dir);
  } catch {
    // Windows opens the folder to resolve it, which an ACL that denies writing refuses; the
    // folder is still reported by the link step.
  }
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function directoryIdentity(dir: string) {
  try {
    const stat = statSync(dir, { bigint: true, throwIfNoEntry: false });
    if (stat?.isDirectory() && stat.ino !== 0n) return `${stat.dev}:${stat.ino}`;
  } catch {
    return undefined;
  }
}

/** What `usableCopy` knows about the folders of this run, by real path. */
interface FolderIndex {
  former: ReadonlySet<string>;
  reportsByDir: ReadonlyMap<string, TargetReport>;
  agentsByDir: ReadonlyMap<string, ReadonlySet<string>>;
}

async function usableCopy(run: Run, folders: FolderIndex, dir: string, wanted: DesiredLink) {
  try {
    const key = realDir(dir);
    const report = folders.reportsByDir.get(key);
    const readers = folders.agentsByDir.get(key);
    if (
      !report ||
      !readers ||
      report.skipped ||
      report.errors.length ||
      report.foreign.includes(wanted.name)
    )
      return false;
    const planned =
      run.dryRun && (report.created.includes(wanted.name) || report.replaced.includes(wanted.name));
    const file = join(planned ? wanted.target : resolve(dir, wanted.name), "SKILL.md");
    const plannedCopy = planned && run.options.copy;
    if (plannedCopy) {
      if (!resolvedHashes(run.places, wanted.target, wanted.root)["SKILL.md"]) return false;
    } else {
      if (!independentSkill(file, folders.former)) return false;
      if (
        [...readers].some((agent) => Object.hasOwn(SKIP_LINKED_SKILL_MD, agent)) &&
        lstat(file)?.isSymbolicLink()
      )
        return false;
    }
    if (!readers.has("gemini-cli")) return true;
    const found = await resolveSource(dirname(file));
    try {
      return found.skills.some((skill) => skill.path === ".");
    } finally {
      await found.dispose();
    }
  } catch {
    return false;
  }
}

/**
 * Links the program made in folders it no longer links into are removed. A folder that is a
 * link, or another path to a current target, is left alone.
 */
async function pruneFormerTargets(run: Run) {
  const current = new Set(run.targets.map((target) => realDir(target.dir)));
  const currentIdentities = new Set(run.targets.map(({ dir }) => directoryIdentity(dir)));
  currentIdentities.delete(undefined);
  // Two spellings of one folder (a link in a parent folder) are one former folder, pruned once
  // with every replacement either spelling has.
  const formerDirs = new Map<string, string>();
  for (const dir of run.host.formerTargets(run.targets)) {
    const key = realDir(dir);
    if (
      lstat(dir)?.isDirectory() &&
      !current.has(key) &&
      !currentIdentities.has(directoryIdentity(dir)) &&
      !formerDirs.has(key) &&
      existsSync(join(dir, recordFile(run.places)))
    )
      formerDirs.set(key, dir);
  }
  const replacements = new Map<string, Set<string>>();
  for (const [dir, next] of run.host.replacementTargets?.(run.targets) ?? []) {
    const known = replacements.get(realDir(dir));
    if (known) for (const target of next) known.add(target);
    else replacements.set(realDir(dir), new Set(next));
  }
  const agentsByDir = new Map<string, Set<string>>();
  for (const { dir, agents } of run.targets) {
    const key = realDir(dir);
    const readers = agentsByDir.get(key) ?? new Set<string>();
    for (const agent of agents) readers.add(agent);
    agentsByDir.set(key, readers);
  }
  const folders: FolderIndex = {
    former: new Set(formerDirs.keys()),
    reportsByDir: new Map(run.targetReports.map((report) => [realDir(report.dir), report])),
    agentsByDir,
  };
  for (const [key, dir] of formerDirs) {
    const next = replacements.get(key);
    // A skill stays in its former folder while a folder that replaces it has no usable copy.
    const keep = async (name: string) => {
      const wanted = run.byKey.get(nameKey(name));
      if (!next || !wanted) return false;
      for (const target of next) if (!(await usableCopy(run, folders, target, wanted))) return true;
      return false;
    };
    run.targetReports.push(await pruneFormerTarget(run.places, dir, keep, run.dryRun));
  }
}

/** The sorted, distinct values of a list. */
const sortedSet = (values: Iterable<string>) => [...new Set(values)].sort();

async function buildReport(
  run: Run,
  fileLinks: ReturnType<typeof linkFiles>,
  entries: ReturnType<typeof syncEntries>,
  forks: Awaited<ReturnType<typeof checkForks>>,
): Promise<Report> {
  const forked = new Set(Object.keys(run.loaded.root.forks).map(nameKey));
  const linkedItem = (source: string, item: string) =>
    fileLinks.links.some((link) => link.source === source && link.item === item);
  return {
    version: 1,
    host: hostname(),
    program: { name: run.places.program, version: run.host.version },
    manifest: run.manifest,
    startedAt: run.startedAt,
    finishedAt: run.startedAt,
    dryRun: run.dryRun,
    offline: run.offline,
    ok: true,
    ...(run.dryRun ? { previewLimitations: run.previewLimitations } : {}),
    sources: run.results.map(
      ({ skills: _skills, files: _files, previewLimitation: _previewLimitation, ...rest }) => rest,
    ),
    skills: {
      total: run.winners.size,
      names: [...run.winners.keys()].sort(),
      added: sortedSet(run.targetReports.flatMap((target) => target.created)),
      removed: sortedSet(run.targetReports.flatMap((target) => target.removed)),
      updated: sortedSet(
        run.results.flatMap((result) =>
          result.updated.filter((skill) => sourceWon(run, result, skill)),
        ),
      ),
    },
    files: {
      total: fileLinks.links.length,
      links: fileLinks.links,
      added: fileLinks.created,
      updated: sortedSet(
        run.results.flatMap((result) =>
          result.files
            .filter((entry) => entry.updated)
            .map((entry) => itemId(entry.kind, entry.path))
            .filter((item) => linkedItem(result.id, item)),
        ),
      ),
      removed: fileLinks.removed,
      replaced: fileLinks.replaced,
      adopted: fileLinks.adopted,
      foreign: fileLinks.foreign,
    },
    entries: {
      total: entries.total,
      added: entries.added,
      updated: entries.updated,
      removed: entries.removed,
      adopted: entries.adopted,
      held: entries.held,
      foreign: entries.foreign,
      review: entries.review,
      skipped: entries.skipped,
    },
    shadowed: [
      ...run.shadowed.filter((entry) => !forked.has(nameKey(entry.skill))),
      ...fileLinks.shadowed,
      ...entries.shadowed,
    ],
    renamed: [...run.winners.keys()].flatMap((name) => {
      const old = renamedFrom(run.state, run.winners, name);
      return old === undefined ? [] : [{ from: old.from, to: name }];
    }),
    edited: run.results.flatMap((result) =>
      result.edited.map((entry) => ({ source: result.id, ...entry })),
    ),
    held: run.results.flatMap((result) =>
      result.held ? [{ source: result.id, ...result.held }] : [],
    ),
    pending: [
      ...run.results.flatMap((result) =>
        result.pending.map((entry) => ({ source: result.id, ...entry })),
      ),
      ...forks.updates.map((update) => ({ ...update, reason: "fork" as const })),
    ],
    targets: run.targetReports,
    hooks: [],
    warnings: [
      ...run.warnings,
      ...forks.warnings,
      ...run.loaded.warnings,
      ...run.results.flatMap((result) => result.warnings),
      ...fileLinks.warnings,
      ...entries.warnings,
      ...(await unmatchedHooks(run.places, run.loaded, run.results)),
    ],
    errors: [
      ...run.adoptionErrors,
      ...run.results.flatMap((result) => (result.error ? [`${result.id}: ${result.error}`] : [])),
      ...run.targetReports.flatMap((target) => target.errors),
      ...fileLinks.errors,
      ...entries.errors,
    ],
  };
}

/**
 * A merge's conflict markers are in the copy agents use, as git leaves them in a working tree;
 * until they are resolved and `merge` runs again, the skill is reported as held.
 */
function holdConflicts(run: Run, report: Report) {
  for (const [name, conflict] of Object.entries(run.state.conflicts ?? {})) {
    const files = unresolvedFiles(conflict);
    if (files.length > 0)
      report.held.push({
        source: run.state.skills[name]?.source ?? itemSource(run.state, run.loaded, name) ?? name,
        reason: `${name} has unresolved merge conflicts; resolve them, then run \`${run.places.program} merge ${name}\``,
        files,
      });
  }
}

/** Records the linked skills in state.json, then runs the hooks the changes made due. */
async function recordAndRunHooks(run: Run, report: Report, publishedAt: string) {
  recordSkills(run.state, run.winners, run.startedAt, publishedAt);
  run.stateFile.save();
  run.doing = "running hooks";
  report.hooks = await runHooks(
    run.places,
    run.host,
    run.loaded,
    [...new Set([...(run.state.hooksDue ?? []), ...run.results.flatMap(changesOf)])],
    report,
  );
  run.signal.throwIfAborted();
  delete run.state.hooksDue;
  for (const hook of report.hooks)
    if (hook.code !== 0) report.errors.push(`hook ${hook.name} exited with ${hook.code}`);
  run.stateFile.save();
}

/** Writes last-run.json, then hands the report to `report.run` and the hub. */
async function publishReport(run: Run, report: Report) {
  await run.host.beforeReport?.(run.loaded, run.signal);
  run.signal.throwIfAborted();
  writeJson(placePaths(run.places).lastRun(), report);
  if (run.loaded.root.report) {
    run.doing = "running report.run";
    const reportRun = await exec(run.loaded.root.report.run, [], {
      shell: true,
      input: JSON.stringify(report),
      timeoutMs: 120_000,
    });
    if (reportRun.code !== 0)
      report.warnings.push(
        `report.run exited with ${reportRun.code}: ${(reportRun.stderr || reportRun.stdout).trim()}`,
      );
  }
  if (run.loaded.root.hub) {
    run.doing = "posting the report";
    const failed = await postToHub(run.loaded.root.hub, report, run.signal);
    run.signal.throwIfAborted();
    if (failed) report.warnings.push(failed);
  }
  if (report.warnings.length) writeJson(placePaths(run.places).lastRun(), report);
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
    if (run.host.legacyVersionKey && !Object.hasOwn(report, run.host.legacyVersionKey)) {
      Object.defineProperty(report, run.host.legacyVersionKey, {
        value: run.host.version,
        enumerable: true,
      });
    }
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
      await session.prefetch?.finish();
    } finally {
      await settled();
      cleanUp();
    }
  }
}

/**
 * An edited copy in an agent folder (`--copy`) is an edit of its skill: the files it changed go
 * into the folder it was copied from, the store or the folder linked in place, so every agent
 * shows the edit, sync holds upstream changes for it, and `status`, `diff` and `merge` find it.
 * When that folder changed too since the copy was made, both stay as they are and the link step
 * warns. Returns what to tell the user.
 */
function adoptCopyEdits(
  places: Places,
  dirs: readonly string[],
  dryRun: boolean,
  errors: string[],
  previewLimitations: string[],
): string[] {
  const said: string[] = [];
  for (const dir of dirs) {
    if (!existsSync(join(dir, recordFile(places)))) continue;
    try {
      const manifest = readTargetManifest(places, dir);
      let changed = false;
      for (const [name, record] of Object.entries(manifest.links)) {
        if (record.kind !== "copy" || !record.hashes) continue;
        const copy = join(dir, name);
        try {
          if (!lstat(copy)?.isDirectory() || !lstat(record.target)?.isDirectory()) continue;
          const now = hashDir(places, copy);
          const files = changedFiles(record.hashes, now);
          if (files.length === 0) continue;
          if (!sameTree(resolvedHashes(places, record.target, record.root), record.hashes))
            continue;
          // A link moves as the file it points to, and a linked SKILL.md in place stays a link.
          if (files.some((file) => lstat(join(record.target, file))?.isSymbolicLink())) continue;
          // An edit goes into the source folder itself, never through a link on the way to it:
          // a link the copy left out may lead out of the source.
          const through = files.find(
            (file) => linkOnPath(copy, file) || linkOnPath(record.target, file),
          );
          const { root } = record;
          const outside =
            root !== undefined && !inside(realpathSync(root), realpathSync(record.target));
          if (through !== undefined || outside) {
            said.push(
              `${tildify(copy)} has local edits that could not be moved: ${outside ? `${tildify(record.target)} is outside ${tildify(root)}` : `${through} is behind a link in ${tildify(record.target)}`}`,
            );
            continue;
          }
          if (dryRun) {
            const note = `would move the edits in ${tildify(copy)} (${files.join(", ")}) into ${tildify(record.target)}, which every agent shows`;
            said.push(note);
            previewLimitations.push(note);
            continue;
          }
          for (const file of files) {
            const to = join(record.target, file);
            if (now[file] === undefined) rmSync(to, { force: true });
            else {
              mkdirSync(dirname(to), { recursive: true });
              copyFileSync(join(copy, file), to);
            }
          }
          record.hashes = now;
          changed = true;
          said.push(
            `${tildify(copy)} had local edits (${files.join(", ")}); they are now edits of ${name} in ${tildify(record.target)}, which every agent shows`,
          );
        } catch (error) {
          said.push(
            `${tildify(copy)} has local edits that could not be moved: ${errorText(error)}`,
          );
        }
      }
      if (changed) writeJson(join(dir, recordFile(places)), manifest);
    } catch (error) {
      errors.push(`${tildify(dir)}: could not adopt copied edits: ${errorText(error)}`);
    }
  }
  return said;
}

function checkStoreRecovery(places: Places, id: string, command: string) {
  const store = placePaths(places).store(id);
  for (const kind of [undefined, ...ITEM_KINDS]) {
    const parent = kind === undefined ? join(store, "live") : join(store, kind, "live");
    if (!existsSync(parent)) continue;
    for (const name of readdirSync(parent)) {
      const live = join(parent, name);
      if (!lstat(live)?.isDirectory()) continue;
      const recovery = activeMergeRecovery(places, live);
      if (recovery !== undefined) {
        const item = kind === undefined ? name : itemId(kind, itemPath(name));
        throw new UserError(
          `${item} has an interrupted merge at ${recovery}; restore ${id} to the manifest if removed, then run \`${command} merge ${item}\` before syncing this source`,
        );
      }
    }
  }
}

/**
 * Forgets the vendored copies of a source the manifest no longer declares, or no longer vendors
 * (`why` says which). Every copy in the store moves to the backup folder first when it has local
 * edits, or has no install record to tell: a sync killed before it saved state.json leaves copies
 * without one, which the user may have edited since. Unedited ones are deleted with the store.
 * Returns what to tell the user.
 */
function retireStore(
  places: Places,
  id: string,
  state: State,
  backupRoot: string,
  why: string,
): string[] {
  const said: string[] = [];
  const store = placePaths(places).store(id);
  const sourceState = state.sources[id];
  // Skills, then each kind of file, whose folders in the store hold one file each.
  const parts = [
    {
      dir: store,
      records: sourceState?.skills ?? {},
      backup: join(backupRoot, id),
      name: (n: string) => n,
    },
    ...ITEM_KINDS.map((kind) => ({
      dir: join(store, kind),
      records: sourceState?.files?.[kind]?.items ?? {},
      backup: join(backupRoot, id, kind),
      name: (n: string) => itemId(kind, itemPath(n)),
    })),
  ];
  for (const part of parts) {
    const liveDir = join(part.dir, "live");
    const onDisk = existsSync(liveDir) ? readdirSync(liveDir) : [];
    for (const name of onDisk) {
      const live = join(liveDir, name);
      if (!lstat(live)?.isDirectory()) continue;
      const record = Object.hasOwn(part.records, name) ? part.records[name] : undefined;
      const files = record ? changedFiles(record.hashes, hashDir(places, live)) : [];
      if (record && files.length === 0) continue;
      const to = join(part.backup, name);
      moveDir(places, live, to);
      said.push(
        record
          ? `${why}; ${part.name(name)} had local edits (${files.join(", ")}), so it was moved to ${tildify(to)}`
          : `${why}; ${part.name(name)} had no install record to tell whether it was edited, so it was moved to ${tildify(to)}`,
      );
    }
  }
  rmSync(store, { recursive: true, force: true });
  delete state.sources[id];
  return said;
}

/** The source a file's item id names in the store, the first in the manifest that keeps it. */
function itemSource(state: State, loaded: Plan, id: string): string | undefined {
  const item = parseItemId(id);
  if (!item) return undefined;
  const key = itemName(item.path);
  return loaded.sources.find((source) => {
    const files = state.sources[source.id]?.files?.[item.kind];
    return files && (Object.hasOwn(files.items, key) || Object.hasOwn(files.pending, key));
  })?.id;
}
