---
title: How a sync works
description: Understand the sync pipeline, vendored store, shadowing rules, dry-run isolation, state recovery, and sync lock.
navigation.order: 1
icon: i-lucide-workflow
---

A sync runs eight stages under one lock and saves state after each source that changed, so an interrupted run never orphans files in the store. A whole sync times out after 60 minutes, naming the active stage.

## One sync runs eight stages in order

```mermaid
flowchart LR
  A["Take sync lock"] --> B["Load plan and state"]
  B --> C["Fetch sources"]
  C --> D["Link skills"]
  D --> E["Prune former targets"]
  E --> F["Link files and merge configs"]
  F --> G["Save state and run hooks"]
  G --> H["Write and send report"]
```

After each source, the sync saves changes to `state.json`; a new `fetchedAt` date alone waits for the next save. A target folder that cannot be written is an error in the report and does not stop the others. A folder in `formerTargets` keeps a skill while a `replacementTargets` folder has no usable copy of it. Interrupted [plan hooks](/reference/sync#plan-and-sources) stay due in `state.hooksDue` for the next run. Last, still under the lock, `host.beforeReport` runs, the report is written to `<state>/last-run.json`, the plan's `root.report.run` command gets it as JSON on stdin, and it is POSTed to the `root.hub` URL when the plan names one.

## The store and shadowing

The **store** (`<state>/store/<id>`) holds copies of vendored sources (`git`, `npm`, `index`) in `live/<name>`, `base/<name>` and `upstream/<name>`. Working `clone` and `local` sources link in place so edits appear immediately. A real sync fetches up to four clones together, never two that share a folder or repository, and merges them in plan order.

A sync reads an `index` source's index every time, but downloads an archive only when its `digest` differs from the one the installed copy came from. It reads up to four sites together, one source at a time for each origin, and applies them in plan order. A skill without a `digest` is downloaded on every sync.

For `npm` sources, a sync looks up versions and downloads tarballs up to four requests at a time, and unpacks them in plan order. Tarballs wait in memory, 64 MB together at most. One that passes that limit, or that is still arriving after 5 seconds, is downloaded in its source's turn.

From a `git` source's repository, a sync downloads only the folders that hold a `SKILL.md`. It downloads every file when a source of that repository sets `files` or is a working `clone`, when a skill is at the root or holds a link, or when most files belong to skills. A fork's upstream is downloaded the same way, or whole when its folder there has no `SKILL.md`. A sync checks up to four fork repositories together and tries one again, once, when its connection drops within a second (30 seconds when git may need a terminal for a password). One that fails gives a warning for each of its forks.

When a later source defines a skill, file or MCP server that an earlier one already provides, **shadowing** lets the first source win. Skill names differing only in case or Unicode form count as one, matching macOS and Windows folders (files fold case on macOS and Windows only; MCP server names match exact case). Losers appear in `report.shadowed` as `{ skill, winner, loser }`; upstream case or Unicode renames appear in `report.renamed` as `{ from, to }`.

```ts
import { standardPlaces } from "fleethosts/places";
import { type LocalSource, sync, type SyncHost } from "skillrc/sync";

const places = standardPlaces("mytool");
const mine: LocalSource = {
  kind: "local", id: "mine", local: "/home/me/skills", skills: "*",
  adopt: false, update: "auto", origin: "mytool.json",
};
const more: LocalSource = { ...mine, id: "more", local: "/home/me/more-skills" };
const host: SyncHost = {
  load: async () => ({
    name: "mytool.json",
    plan: {
      root: { file: "mytool.json", agents: ["claude-code"], sources: [mine, more], forks: {}, hooks: [] },
      sources: [mine, more],
      warnings: [],
    },
  }),
  targets: async () => [{ dir: "/home/me/.claude/skills", agents: ["claude-code"] }],
  formerTargets: () => [],
  kinds: {},
  command: "mytool",
  version: "1.0.0",
};

const report = await sync(places, host);
```

`report.shadowed` lists the loser:

```json [Output]
[
  {
    "skill": "standup",
    "winner": "mine",
    "loser": "more"
  }
]
```

## What a dry run does instead

A dry run takes no lock and writes only to a scratch cache (`<tmp>/<program>-dry-*`). Online, it copies what the real cache holds of a git or npm source there and downloads the rest. It skips `host.notes`, `host.beforeReport`, plan hooks, `last-run.json` and state writes. Offline, it reads the real cache. Unmodeled effects appear in `report.previewLimitations`.

## The state folder and recovery

The **state folder** (`places.state`) holds `state.json`, `last-run.json`, `sync.lock`, `store/` and `backup/`. Missing, corrupt or foreign-version `state.json` reads as empty. A real sync sets `backupInvalid: true` to copy bad state to `<state>/backup`, rebuilds what it can from the store, and marks unverified copies as edited. When `state.json` is corrupt, `sync(places, host)` returns these `report.warnings`.

```ts
import { sync } from "skillrc/sync";

// Uses `places` and `host` (with a `team` git source).
const report = await sync(places, host);
```

```json [Output]
[
  "~/.local/state/mytool/state.json was corrupt so mytool started a new one and kept the old one at ~/.local/state/mytool/backup/state-2026-12-17T10-51-11-396Z.json",
  "team: state.json had no install record of Changelog, code-review, so mytool rebuilt it from the copy it kept in the store"
]
```

## The sync lock

The **sync lock** (`<state>/sync.lock`) allows one sync or state command at a time. Calling `takeLock` creates it atomically and throws `LockHeldError` while held. A concurrent `sync` or unrelated `withSyncLock` in the same process hits the lock, while a `sync` inside `withSyncLock` shares it.

A lock breaks with a warning when:

- its process is gone, or its pid belongs to another program
- the machine restarted since it was taken (Linux only)
- it is older than two hours (`LOCK_MAX_AGE_MS`)

Locks from another host or container stay held for two hours.

## Related

- [Run a sync](/guide/sync)
- [What skillrc owns](/concepts/ownership)
- [`skillrc/sync`](/reference/sync)
