import { hostname } from "node:os";
import { setImmediate as yieldToWatchdog } from "node:timers/promises";
import { exec } from "fleethosts/exec";
import { type Places, placePaths, envName } from "fleethosts/places";
import {
  errorMessage,
  globFilter,
  GlobWorkLimitError,
  isRecord,
  nameKey,
  readJsonOrNothing,
  splitHookPattern,
  writeJson,
} from "../../io/index.ts";
import { checkForks, unresolvedFiles } from "../edits.ts";
import { syncEntries } from "../entrysync.ts";
import { itemId, linkFiles } from "../files.ts";
import { type Plan, type Source, type SyncHost } from "../plan.ts";
import { type HookRun, type Report } from "../report.ts";
import { type SourceResult, sourceFiles } from "../sources.ts";
import { changesOf, itemSource, recordSkills, skillRenames } from "./records.ts";
import { type Run, sourceWon } from "./run.ts";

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

export function carryOver(places: Places, report: Report, only: string) {
  const raw = readJsonOrNothing(placePaths(places).lastRun());
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.sources)) return;
  // SAFETY: a report this program wrote: the version and sources list are checked above.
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

/** The sorted, distinct values of a list. */
const sortedSet = (values: Iterable<string>) => [...new Set(values)].sort();

export async function buildReport(
  run: Run,
  fileLinks: ReturnType<typeof linkFiles>,
  entries: ReturnType<typeof syncEntries>,
  forks: Awaited<ReturnType<typeof checkForks>>,
): Promise<Report> {
  const forked = new Set(Object.keys(run.loaded.root.forks).map(nameKey));
  // Two sources can offer the same item. Only changes from the one linked count.
  const changed = new Map<string, Set<string>>();
  for (const result of run.results) {
    const items = changed.get(result.id) ?? new Set<string>();
    for (const entry of result.files) if (entry.updated) items.add(itemId(entry.kind, entry.path));
    if (items.size) changed.set(result.id, items);
  }
  const updated = new Set<string>();
  for (const { source, item } of fileLinks.links) {
    if (!changed.size) break;
    const items = changed.get(source);
    if (!items?.delete(item)) continue;
    updated.add(item);
    if (!items.size) changed.delete(source);
  }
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
      updated: [...updated].sort(),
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
    renamed: skillRenames(run.state, run.winners, run.byKey),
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
export function holdConflicts(run: Run, report: Report) {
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
export async function recordAndRunHooks(run: Run, report: Report, publishedAt: string) {
  recordSkills(run.state, run.winners, run.startedAt, publishedAt, report.renamed);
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
  run.stateFile.checkpoint();
}

/** Writes last-run.json, then hands the report to `report.run` and the hub. */
export async function publishReport(run: Run, report: Report) {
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
