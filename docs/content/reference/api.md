---
title: API reference
description: Look up skillrc's three entries, Places, error classes, environment variables, and every timeout and size cap.
navigation.order: 1
icon: i-lucide-braces
---

skillrc exports three entries and no root module. Internal helpers and type aliases not shown here are in the package's `.d.ts` declarations.

## Entries

- [`skillrc/io`](/reference/io) — config editors, TOML/JSON helpers, caches, archives, locks, links, hashes and paths.
- [`skillrc/definitions`](/reference/definitions) — MCP parsers/translators, hook validators/writers, `codexModelWith` and per-agent formats.
- [`skillrc/sync`](/reference/sync) — `sync`, `Plan`, sources, `SyncHost`, `Report`, state, revisions, edits, team checks and `skills` re-exports.

## `Places`

Every file function takes `Places` first (from `fleethosts/places`, re-exported by `skillrc/io`) and names files, locks, git refs and variables after `places.program`. `standardPlaces("mytool")` returns absolute paths.

```ts
interface Places {
  program: string;
  state: string;
  config: string;
  legacyHookMark?: string;
}
```

## Error classes

Git failures throw `GitError` from `fleethosts/exec`.

| Class | Entry | Extends | Thrown when |
| --- | --- | --- | --- |
| `UserError` | `skillrc/io` | `Error` | User-fixable mistake; print one line, no stack |
| `LockHeldError` | `skillrc/io` | `UserError` | Live holder owns `<state>/sync.lock`; exposes `.pid` |
| `JsonFileError` | `skillrc/io` | `Error` | `readJson` fails to parse JSON |
| `SkillTooLargeError` | `skillrc/io` | `Error` | Skill copy exceeds `SKILL_LIMITS` |
| `GlobWorkLimitError` | `skillrc/io` | `Error` | Glob exceeds matching work limit |
| `McpFileError` | `skillrc/definitions` | `Error` | Non-JSON or missing `mcpServers` |
| `HookFileError` | `skillrc/definitions` | `Error` | Invalid hook file or definition name |

## Environment variables

`<PROGRAM>` is `places.program` uppercased with non-alphanumerics replaced by `_`.

| Variable | Direction | Meaning |
| --- | --- | --- |
| `<PROGRAM>_SYNC_TIMEOUT_MS` | Read | Whole-sync timeout in ms when `> 0` and `< LOCK_MAX_AGE_MS` |
| `<PROGRAM>_LOCK_WAIT_MS` | Read | `withSyncLock` wait in ms when set and `>= 0` |
| `<PROGRAM>_FETCH_WAIT_MS` | Read | Shortens `createCappedFetch` wait when `> 0` and `< 30000` |
| `<PROGRAM>_HOOK` | Set | Running plan hook's `name` |
| `<PROGRAM>_CHANGED` | Set | Matched `<source>:<file>` lines joined by `\n` |
| `npm_config_registry`, `NPM_CONFIG_REGISTRY` | Read | npm registry fallback order before `https://registry.npmjs.org` |
| `NPM_TOKEN` | Read | Bearer token for registry and same-origin tarballs unless `sendToken: false` |
| `XDG_CONFIG_HOME`, `XDG_STATE_HOME` | Read | Returned by `xdgDir` only when set to an absolute path |

## Limits and timeouts

| Limit | Value | Scope |
| --- | --- | --- |
| Whole sync timeout | 60 minutes | `sync` (names the active stage) |
| Sync lock max age (`LOCK_MAX_AGE_MS`) | 2 hours (`7_200_000 ms`) | Any older lock breaks as stale |
| `withSyncLock` wait / retry | 10 s / 250 ms | Waiting for another sync |
| File lock stale age (`staleMs`) | 10 s (`10_000 ms`) | `lockFile` and `editConfigFile` |
| Temp sweep max age | 60 minutes | `sweepJsonTemps` |
| `fileStamp` racy window (`racyMs`) | 20 ms | `settled` timestamp age |
| Plan hook timeout / output tail | 5 minutes / 8,000 chars | Each matching plan hook |
| `report.run` / `hub` / index fetch | 120 s / 15 s / 15 s | Report command, POST, index JSON |
| Git cache fetch / clone / clone fetch | 600 s / 600 s / 300 s | `fetchClone` and working clones |
| Process start check (`ps`) | 5 s (`LC_ALL=C`) | Lock holder pid age |
| `createCappedFetch` wait / file / source / concurrency | 30 s / 5 min / 15 min / 8 | HTTP answer/idle, transfer, source |
| `guardedFetch` redirects | 20 | Maximum followed redirects |
| `fetchNpm` packument / tarball | 30 s / 60 s | Packument (with 406/404 fallback), tarball |
| Tarball packed / unpacked / entries | 100 MB / 100 MB / 50,000 | `fetchNpm` and archive readers |
| One skill (`SKILL_LIMITS`) | 10,000 files, 200 MB, depth 32 | `SkillTooLargeError` |
| One source (`SOURCE_LIMITS`) / single file | 50,000 files, 1 GB / 200 MB | Source skills; synced file/definition |
| Glob length (`MAX_GLOB_LENGTH`) / segment | 8,192 UTF-16 units / 255 UTF-8 bytes | `globFilter`; `sourceIdProblem` |
