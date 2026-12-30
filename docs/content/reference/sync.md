---
title: skillrc/sync
description: API reference for sync, Plan, sources, SyncHost, AgentKinds, Report, state, skillRevisions, edit helpers, and team URL checks.
navigation.order: 4
icon: i-lucide-refresh-cw
---

`skillrc/sync` exports the sync engine, state and revision readers, lock wrapper, skill edit helpers, team URL checks and `skills` re-exports. See [Run a sync](/guide/sync) and [How a sync works](/concepts/sync).

## `sync` and `SyncOptions`

```ts
function sync(places: Places, host: SyncHost, options?: SyncOptions): Promise<Report>;

interface SyncOptions {
  dryRun?: boolean;
  offline?: boolean;
  only?: string;
  apply?: string;
  copy?: boolean;
}
```

On POSIX, new links between paths under the root plan’s folder use relative paths so skills and files still work after moving the project. Links through a symlinked destination folder or to external sources use absolute paths.

A real sync runs under `<state>/sync.lock`, throws `LockHeldError` while another live sync runs, and saves `<state>/last-run.json`. A dry run takes no lock, never throws `LockHeldError`, and writes only to its scratch cache. With `copy: true`, edits to a copied skill move back to its source on the next sync.

| Option | Effect |
| --- | --- |
| `dryRun` | Previews without locking, saving state or running hooks |
| `offline` | Skips fetches; syncs from disk |
| `only` | Fetches only this source id; others link from disk |
| `apply` | Applies held updates of this `review` source id |
| `copy` | Copies skills instead of linking (for Codex/Cursor symlinked `SKILL.md`) |

## `Plan` and sources

```ts
interface Plan {
  root: {
    file: string;
    agents: "all" | string[];
    sources: Source[];
    forks: Record<string, { from: string; path: string; upstream?: "git" | "index"; base?: string }>;
    hooks: { name: string; run: string; on: string[] }[];
    hub?: string;
    report?: { run: string };
  };
  sources: Source[];
  warnings: string[];
  failed?: string[];
}
```

Every source has `id`, `update` (`"auto" | "review"`), `origin`, and optional `via`, `skills`, `include`, `exclude`, `files` (`instructions`, `subagents`, `commands`, `mcp` under `"*"`, `agentHooks` by agent id). While `failed` is set, missing sources keep their last links. Calling `isVendored(source)` returns `true` for `git`, `npm` and `index`. A **plan hook** (`root.hooks`, `{ name, run, on }`) runs its `run` command in a shell after a sync changed files that match an `on` pattern, `<source>:<glob>` or `*:<glob>`. The command gets the report as JSON on stdin, and a non-zero exit is an error in the report.

| Kind | Fields | Behaviour |
| --- | --- | --- |
| `git` | `git`, `ref?` | Git cache, vendored in `<state>/store/<id>` |
| `npm` | `npm`, `registry?`, `sendToken` | Registry tarball, vendored in store |
| `index` | `index` | `/.well-known/agent-skills/index.json` or `/.well-known/skills/index.json`, vendored |
| `clone` | `git`, `ref?`, `path`, `adopt`, `followLinks` | Working clone at `path` (fetch + fast-forward), linked in place; `followLinks: true` also follows links that lead out of the clone |
| `local` | `local`, `adopt` | Local folder, linked in place. Changes inside `node_modules` and `.git` folders of a skill are not reported and run no hooks. The first `clone` or `local` with `adopt: true` receives skills from `forkSkill` and `adoptSkill`. |

## `SyncHost` and `AgentKinds`

```ts
interface SyncHost {
  load(ctx: {
    offline: boolean;
    dryRun: boolean;
    signal: AbortSignal;
    cacheRoot?: string;
    only?: string;
    warnings: string[];
  }): Promise<{ plan: Plan; name: string }>;
  targets(agents: "all" | string[], signal: AbortSignal): Promise<{ dir: string; agents: string[]; aliases?: string[] }[]>;
  formerTargets(targets: readonly { dir: string; agents: string[]; aliases?: string[] }[]): string[];
  replacementTargets?(targets: readonly { dir: string; agents: string[]; aliases?: string[] }[]): Map<string, Set<string>>;
  kinds: Readonly<Record<string, AgentKinds>>;
  notes?(plan: Plan, state: State): string[];
  hookEnv?(hook: Hook, changed: string): Record<string, string>;
  beforeReport?(plan: Plan, signal: AbortSignal): Promise<void>;
  command: string;
  version: string;
}

interface AgentKinds {
  home: () => string;
  instructions?: () => string;
  subagents?: () => string;
  commands?: () => string;
  mcp?: { file: () => string; format: "json" | "jsonc" | "toml"; key: readonly string[] };
  agentHooks?:
    | { style: "plugin" }
    | { style: "file"; file: () => string }
    | { style: "entries"; file: () => string; format: "json" | "jsonc"; seed?: Readonly<Record<string, unknown>> }
    | { style: "files"; dir: () => string; prefix: string };
}
```

| Member | Notes |
| --- | --- |
| `load` | Runs inside the lock in a real sync; throw to abort. `cacheRoot` is set only in an online dry run: fetch any remote file the plan extends into it, so the real cache does not move. |
| `targets` / `formerTargets` / `replacementTargets?` | Active targets, old folders to prune, and replacements keeping former links while a replacement lacks a copy |
| `kinds` | Per-agent file, MCP and hook cells (`plugin` Claude Code, `file` Codex, `entries` Gemini CLI/Cursor, `files` Grok) |
| `notes?` / `beforeReport?` | Real sync only; `beforeReport` runs under the lock after hooks and before saving/sending report |
| `hookEnv?` / `command` / `version` | Extra hook env vars; CLI name in messages; version for `report.program.version` |

## `Report`

| Field | Shape / Values |
| --- | --- |
| `version`, `host`, `program`, `manifest` | `1`, hostname, `{ name, version }`, `host.load` name |
| `startedAt`, `finishedAt`, `dryRun`, `offline`, `ok` | ISO strings, mode flags; `ok` is `errors.length === 0` |
| `previewLimitations?` | `string[]` of unmodeled dry-run effects |
| `sources` | `id`, `kind`, `status` (`installed` \| `updated` \| `unchanged` \| `held` \| `review` \| `error` \| `offline`), `from?`, `to?`, `changed`, `held?`, `pending`, `edited`, `added`, `updated`, `removed`, `error?`, `warnings` |
| `skills` | `{ total, names, added, removed, updated }` |
| `files` | `{ total, links, added, updated, replaced?, removed, adopted, foreign }` |
| `entries?` | Optional; `{ total, added, updated, removed, adopted, held, foreign, review, skipped }` |
| `shadowed`, `renamed` | `{ skill, winner, loser }[]` (later source loses); `{ from, to }[]` (case or Unicode rename) |
| `edited`, `held`, `pending` | Local edits; held sources and unresolved conflicts; unapplied updates (`reason: "review" \| "edited" \| "fork"`) |
| `targets`, `hooks`, `warnings`, `errors` | `TargetReport[]`; `{ name, matched, code, output }[]` (last 8,000 chars); note and failure lists |

## State, revisions and `withSyncLock`

```ts
function loadState(places: Places, options?: { warnings?: string[]; backupInvalid?: boolean }): State;
function saveState(places: Places, state: State): void;
function sweepJsonTemps(dir: string): void;
function skillRevisions(state: State): SkillRevision[];
function withSyncLock<T>(places: Places, command: string, work: () => Promise<T>): Promise<T>;
```

| Function | Behaviour |
| --- | --- |
| `loadState` | Reads `<state>/state.json`; missing/corrupt/unknown-version reads empty (`backupInvalid: true` copies to `<state>/backup`) |
| `saveState` / `sweepJsonTemps` | Atomic state write; removes stale temp files from dead local pids or >60 minutes old |
| `skillRevisions` | Pure state read returning `{ name, source: { id, kind }, status, installed, upstream, pendingSince?, conflicts? }[]`; `status` is `current`, `review`, `retained`, or `conflict`. `installed` and `upstream` hold git commit or npm version, or `null` when unprovable; local edits without newer upstream show `current`. |
| `withSyncLock` | Runs `work` under `<state>/sync.lock`, waiting up to 10 s before `UserError`; nested `sync` shares the lock |

## Edit helpers

`editForks` returns a `PlanEdit` (`{ file, push, check(), save() }`); `check` runs before moving files and `save` after.

| Command | Function | Behaviour |
| --- | --- | --- |
| `fork` | `forkSkill(places, plan, name, { dryRun?, editForks })` | Moves vendored git skill into personal source (`adopt: true`); returns `{ name, from, to, fork, manifest }` |
| `merge` | `mergeSkill(places, plan, name, { dryRun?, editForks })` | Merges upstream into edited copy or fork, leaving markers on clash; returns `{ merged, conflicts, markers?, resolved?, into, manifest? }` |
| `adopt` | `adoptSkill(places, plan, path, { dryRun? })` | Moves hand-made skill folder into personal source; returns `{ to, name }` |
| `diff` | `diffSkill(places, plan, name)` / `diffPending(places, plan)` | Diffs local edits or held update; diffs all held updates |
| `diff mcp/...` | `diffEntry(places, kinds, loadPlan, id)` | Diffs `mcp/<agent>/<server>` against manifest; takes `loadPlan: () => Promise<Plan>` |
| `status` | `conflictLines(places, state)` / `forkLines(places, state, loaded?)` | Status lines for unresolved conflicts; forks needing base or upstream merge |

## Team URL checks and `skills` re-exports

| Function | Behaviour |
| --- | --- |
| `teamGitProblem(spec, cwd?, signal?)` | Async; returns problem if local, git-rewritten to local, or Git redirects cannot be disabled, else `undefined` |
| `teamUrlProblem(url)` / `isRemoteGit(spec, rules?)` | Rejects non-http(s) or local host; checks remote git URL after `UrlRewrite` rules |
| `getSupportedAgents()`, `detectAgents(options?)`, `listSkills(options?)` | Re-exported from `skills`, with `AgentInfo`: `{ id, name, projectSkillsDir, globalSkillsDir, universal }` |
