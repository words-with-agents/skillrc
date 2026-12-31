---
title: skillrc/io
description: Signatures, options, and return shapes for config editors, git and npm caches, archives, locks, links, hashes, and paths.
navigation.order: 2
icon: i-lucide-file-code
---

`skillrc/io` exports config editors, TOML and JSON helpers, git and npm caches, archive readers, locks, entry and link helpers, file hashes and path utilities. It also re-exports `Places`.

## Config editors

See [Edit config files](/guide/config-files).

```ts
function editConfigFile(
  places: Places,
  file: string,
  plan: (root: Record<string, unknown> | undefined) => readonly KeyEdit[],
  options?: {
    format?: "json" | "jsonc";
    create?: boolean;
    mode?: number;
    dryRun?: boolean;
    lock?: boolean;
    staleMs?: number;
  },
): { changed: boolean; skipped?: string; error?: string };

interface KeyEdit {
  path: readonly string[];
  value?: unknown;
  item?: number;
  insert?: boolean;
}

function readConfigFile(file: string, format?: "json" | "jsonc"): { root?: Record<string, unknown>; error?: string };
function valueAt(root: unknown, path: readonly string[]): unknown;
function lockFile(file: string, staleMs?: number): (() => void) | undefined;
function readText(file: string): string | undefined;
function replaceIfUnchanged(
  places: Places,
  target: string,
  snapshot: string | undefined,
  text: string,
  mode: number | undefined,
): boolean;
```

| Option / Helper | Default / Behaviour |
| --- | --- |
| `format` | By extension: `"jsonc"` for `.jsonc`, else strict `"json"` |
| `create` / `mode` | `false` (missing sets `skipped`); created file mode `0o600` (existing kept) |
| `dryRun` / `lock` / `staleMs` | `false` (no lock/write); `true` (`<file>.lock`); `10_000` ms |
| `editConfigFile` | Returns config edit errors in `error`. File I/O and callback errors can throw. Follows symlinks. `[]` writes nothing. `skipped`: busy lock, concurrent edit, or missing without `create`. `error`: invalid JSON, repeated key, dangling link, lock failure, or unplaceable edit. |
| `readConfigFile` / `valueAt` | Prototype-free `{ root }`, `{ error }`, or `{}`; walks `path` to first missing key |
| `lockFile` / `readText` / `replaceIfUnchanged` | Takes `<file>.lock` (`undefined` if busy); reads UTF-8; renames temp only if unchanged |

## TOML and JSON helpers

```ts
function setTomlTable(
  places: Places,
  text: string,
  table: string,
  name: string,
  value: unknown,
): { text: string } | { refused: string };
function readTomlTable(text: string, table: string, name: string): unknown;
function readToml(text: string): Record<string, unknown>;
function manageTomlString(
  text: string,
  key: string,
  value: string,
  enabled: boolean,
  doc?: Record<string, unknown>,
): { text: string; doc: Record<string, unknown> } | { refused: string };
function editJsonText(text: string, before: unknown, after: unknown, notes?: string[]): string | undefined;
```

| Helper | Behaviour |
| --- | --- |
| `setTomlTable` | Sets or removes (`undefined`) `[<table>.<name>]` header tables; refuses invalid TOML, inline/dotted entries or edits affecting other tables |
| `readTomlTable` / `readToml` | Reads `[<table>.<name>]` (`undefined` if absent) or whole document; throws on invalid TOML (line/column only) |
| `manageTomlString` | Adds top-level string (`enabled: true`) or removes its exact line (`false`); pass `doc` to skip reparsing; refuses conflicts; throws on invalid TOML |
| `editJsonText` | Minimal JSON diff from `before` to `after` keeping one-line arrays inline; returns `undefined` on comments, deep trees or repeated keys (`notes`) |

## Git cache

Fetches are shallow (`--depth 1 --no-tags`), write each new commit to a fresh folder, and rename it into place so killed fetches clean up on the next call. Commit ids (7–40 hex digits) fetch once; a short id missed shallowly falls back to fetching branches and tags. See [Fetch from git and npm](/guide/fetching).

```ts
function fetchClone(
  places: Places,
  url: string,
  ref: string | undefined,
  root: string,
  options?: {
    offline?: boolean;
    readOnly?: boolean;
    cacheUrl?: string;
    skillsOnly?: boolean;
    signal?: AbortSignal;
    check?: (url: string, cwd: string) => Promise<string | undefined>;
  },
): Promise<CachedClone>;

interface CachedClone {
  dir: string;
  commit: string;
  collisions: { path: string; kept: string }[];
  refused: { path: string; problem: string }[];
  submodules: string[];
  skillsOnly?: true;
  repo?: string;
  previous?: string;
}

function gitUrl(spec: string): string;
function repoKey(spec: string): string;
function cloneKey(url: string, ref?: string): string;
function hasCachedClone(url: string, ref: string | undefined, root: string): boolean;
function isCommitRef(ref: string): boolean;
function withGitTree<T>(
  repo: string,
  commit: string,
  read: (dir: string) => Promise<T> | T,
  options?: { skillsOnly?: boolean },
): Promise<T>;
```

| Option / Helper | Behaviour |
| --- | --- |
| `offline` / `readOnly` | Return cached commit (`readOnly` runs no `git`); both throw `UserError` if never fetched (`readOnly` also if checkout missing) |
| `skillsOnly` | Downloads and writes only the files of folders with a `SKILL.md`, plus links, `.gitattributes` and the manifests that list skills; every folder is there. Brings every file when a skill is at the root or holds a link, or when most files belong to skills. A later call without it downloads the rest, or throws `UserError` with `offline` or `readOnly`. A server that refuses to leave files out sends them all |
| `cacheUrl` / `check` / `signal` | Cache key URL; pre-fetch URL guard throwing `UserError` (disables git redirects); abort signal |
| `gitUrl` / `repoKey` | Expands `owner/repo`, `github:`, `gitlab:`; normalizes URL to lowercased `host/path` |
| `cloneKey` / `hasCachedClone` | First 16 hex digits of `sha256("<url>#<ref>")`; checks cached checkout |
| `isCommitRef` / `withGitTree` | True for 7–40 hex digits; checks out `commit` from bare `repo` into temp dir for `read`, then deletes it; downloads nothing, so pass `skillsOnly` for a commit fetched with it |

## npm and archives

Registry and token variables follow [Environment variables](/reference/api#environment-variables) (`.npmrc` is never read). Every tarball is checked against the registry's `integrity` or `shasum` after download, and missing hashes are refused. Archive links and escaping paths are refused before reading entry bodies. See [Limits and timeouts](/reference/api#limits-and-timeouts).

```ts
function fetchNpm(
  places: Places,
  spec: string,
  registry: string | undefined,
  cacheRoot: string,
  options?: { sendToken?: boolean; fetch?: typeof fetch; signal?: AbortSignal },
): Promise<{ dir: string; version: string; packageKey: string }>;
function parseNpmSpec(spec: string): { name: string; want: string };
function createCappedFetch(
  places: Places,
  refused: string[],
  budget?: FetchBudget,
  original?: typeof fetch,
): typeof fetch;
interface FetchBudget {
  before(url: string): string | undefined;
  after(url: string, body: Uint8Array, unpacked: Buffer | undefined): string | undefined;
  received?(bytes: number): void;
}
function guardedFetch(problem: (url: string) => string | undefined, base?: typeof fetch): typeof fetch;
function readTarFiles(places: Places, archive: Uint8Array): Map<string, { bytes: Uint8Array; execute: number }>;
function tarFileSizes(places: Places, tar: Uint8Array): { name: string; size: number }[];
function zipEntries(places: Places, zip: Uint8Array): Generator<{ name: string; directory: boolean; size: number }>;
```

| Helper | Behaviour |
| --- | --- |
| `fetchNpm` / `parseNpmSpec` | Unpacks `name`, `name@version`, `name@tag` (`latest` default, no ranges) with integrity check (`sendToken` default `true`, `fetch` default `globalThis.fetch`); splits spec into `{ name, want }` |
| `createCappedFetch` / `guardedFetch` | Enforces timeout/concurrency caps (errors pushed to `refused`); checks URLs and up to 20 redirects, stripping `Authorization` cross-origin |
| `readTarFiles` | Synchronous; reads tar/tgz keeping top-level paths and execute bits; rejects links, escaping paths, duplicates, >100 MB unpacked |
| `tarFileSizes` / `zipEntries` | List regular tar files or zip entries without reading bodies |

## Sync locks

See [The sync lock](/concepts/sync#the-sync-lock).

```ts
function takeLock(
  places: Places,
  file: string,
  mine: string,
  options?: { staleBecause?: (holder: unknown) => string | undefined },
): string | undefined;
function lockText(command?: string): string;
function readLock(file: string):
  | {
      text: string;
      holder: {
        pid: number;
        command?: string;
        started?: number;
        at: number;
        host?: string;
        boot?: string;
        ns?: string;
        uptime?: number;
        ticks?: number;
        empty?: boolean;
      };
    }
  | undefined;
function syncRunning(places: Places): boolean;
const LOCK_MAX_AGE_MS: number; // 7_200_000 (2 hours)
```

| Export | Behaviour |
| --- | --- |
| `takeLock` | Creates `file` atomically; throws `LockHeldError` if live; returns warning note when breaking a stale lock |
| `lockText` / `readLock` / `syncRunning` | Builds lock record (`command` default `"sync"`); reads `{ text, holder }`; checks live holder on `<state>/sync.lock` |

## Entries and links

See [What skillrc owns](/concepts/ownership).

```ts
interface EntryRecord { file: string; key: string; hash: string }
interface DesiredLink { name: string; target: string; source: string; root?: string }
interface TargetReport {
  dir: string;
  created: string[];
  replaced: string[];
  removed: string[];
  foreign: string[];
  skipped?: string;
  former?: boolean;
  warnings: string[];
  errors: string[];
}

function decideEntry(state: {
  file: string;
  key: string;
  current?: unknown;
  record?: EntryRecord;
  desired?: unknown;
}): EntryDecision;
function hashValue(value: unknown): string;
function sameValue(a: unknown, b: unknown): boolean;
function createLinkTargetCache(copies?: Map<string, TreeSnapshot>): LinkTargetCache;
function linkTargetDir(
  places: Places,
  dir: string,
  desired: readonly DesiredLink[],
  options?: { copy?: boolean; dryRun?: boolean; cache?: LinkTargetCache; project?: string },
): TargetReport;
function readTargetManifest(places: Places, dir: string, warnings?: string[]): { version: 1; links: Record<string, unknown> };
function recordFile(places: Pick<Places, "program">): string;
function makeLink(
  places: Places,
  link: Pick<DesiredLink, "target" | "root">,
  path: string,
  copy: boolean,
): {
  kind: "symlink" | "junction" | "copy";
  dropped: { path: string; reason: "outside" | "nothing" | "loop" | "again" }[];
};
function linkTarget(path: string): string;
function removeLink(path: string): void;
```

| Export | Behaviour |
| --- | --- |
| `decideEntry` / `hashValue` / `sameValue` | Returns one of ten entry actions; canonical key-sorted JSON sha256 and equality |
| `createLinkTargetCache` | Share one cache across target directories in a single sync. Optionally seed it with unchanged copies keyed by path. Discard it when sources or copies change or the sync ends. |
| `linkTargetDir` / `readTargetManifest` / `recordFile` | Reconciles owned links in `dir`, using relative links within `project` on POSIX when the destination folder has no linked ancestors; reads `.<program>-manifest.json` (corrupt reads empty with warning); returns manifest filename |
| `makeLink` / `linkTarget` / `removeLink` | Creates symlink, junction or copy; resolves target; unlinks without touching target |

## Files, hashes, paths and names

| Signature | Behaviour |
| --- | --- |
| `fileStamp(path, { racyMs = 20 }?)` | `{ stamp, settled }` without following symlinks (`stamp: "missing"` if absent); cache only when `settled` |
| `dirSnapshot(places, dir)` | Returns a `TreeSnapshot` with `hashes` and sorted `executables` in one walk |
| `hashDir(places, dir)` / `changedFiles(before, after)` | Synchronous sha256 map (`/`-separated; links hash `"link:<target>"`); sorted differing paths |
| `readJson(path)` / `writeJson(path, value)` | Parsed JSON or `undefined` (throws `JsonFileError` on bad JSON); atomic 2-space JSON write creating folders |
| `expandPath(path, base = process.cwd())` / `tildify(path)` | Expands `~` and relative paths; replaces home prefix with `~` |
| `xdgDir(name)` | `XDG_CONFIG_HOME` or `XDG_STATE_HOME` when set to an absolute path, else `undefined` |
| `globFilter(glob, label = "glob")` / `globBase(glob)` | Path matcher (`*` one segment, `**` any; throws past `MAX_GLOB_LENGTH` or `GlobWorkLimitError`); prefix before first wildcard |
| `nameKey(name)` / `sourceIdProblem(id)` | NFC lowercased without trailing dots/spaces; Windows device name or >255-byte error, else `undefined` |
