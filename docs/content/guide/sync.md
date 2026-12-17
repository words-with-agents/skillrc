---
title: Run a sync
description: Build a sync plan and SyncHost, preview changes with a dry run, read the report, and hold updates for review.
navigation.order: 3
icon: i-lucide-refresh-cw
---

Call `sync(places, host, options?)` to fetch sources, link skills and files, merge configs, and receive a **report** of what changed or failed.

## Before you start

- Build `places` with `standardPlaces("mytool")`; see [Quick start](/guide/installation).

::steps
### Build a plan

A **source** supplies skills, files and definitions in one of five kinds: `git`, `npm` and `index` copy into the [store](/concepts/sync#the-store-and-shadowing), while `clone` and `local` link in place. A [**plan**](/reference/sync#plan-and-sources) is what your host read from the user's config. It holds `root` (that file's path, agents, forks and hooks), `warnings` and an optional `failed`. Its `sources` lists the root file's first, then those of each file it extends.

```ts
import { standardPlaces } from "fleethosts/places";
import { type GitSource, type LocalSource, type Plan } from "skillrc/sync";

const places = standardPlaces("mytool");
const file = "/home/me/.config/mytool/mytool.json";
const team: GitSource = {
  kind: "git",
  id: "team",
  git: "https://github.com/acme/skills.git",
  skills: "skills/*",
  update: "auto",
  origin: file,
};
const mine: LocalSource = {
  kind: "local",
  id: "mine",
  local: "/home/me/skills",
  adopt: false,
  update: "auto",
  origin: file,
};

const plan: Plan = {
  root: { file, agents: "all", sources: [team, mine], forks: {}, hooks: [] },
  sources: [team, mine],
  warnings: [],
};
```

### Write a host

A [**host**](/reference/sync#synchost-and-agentkinds) (`SyncHost`) loads the plan, names your command, and lists each **target** (an agent's global skills folder). Its `kinds` map says where each agent reads instructions, subagents, commands, MCP servers and hooks. An agent omitted from `kinds` still receives skills, and nothing else.

```ts
import type { SyncHost } from "skillrc/sync";

// Uses `plan` and `file` from above.
const host: SyncHost = {
  load: async () => ({ plan, name: file }),
  targets: async () => [
    { dir: "/home/me/.claude/skills", agents: ["claude-code"] },
    { dir: "/home/me/.agents/skills", agents: ["codex", "opencode"] },
  ],
  formerTargets: () => [],
  kinds: {
    codex: {
      home: () => "/home/me/.codex",
      mcp: { file: () => "/home/me/.codex/config.toml", format: "toml", key: ["mcp_servers"] },
    },
  },
  command: "mytool",
  version: "1.0.0",
};
```

### Preview with a dry run

A **dry run** takes no lock, fetches into a scratch cache, and writes no state or agent files. It still reports source fetch and target permission errors. After a commit adds `changelog` to a synced `team` source, a dry run with `places` and `host` prints the added skill.

```ts
import { sync } from "skillrc/sync";

const preview = await sync(places, host, { dryRun: true });
console.log(preview.skills.added, preview.skills.removed);
```

```text [Output]
[ 'changelog' ] []
```

### Run the sync and read the report

Run the real sync with `places` and `host`. When `report.errors` is empty, `report.ok` is `true`. Entries in `errors` failed to sync, while `warnings` synced with a note.

```ts
import { sync } from "skillrc/sync";

const report = await sync(places, host);
if (!report.ok) console.error(report.errors.join("\n"));
```

After that dry run, the sync writes `/home/me/.claude`. The listing shows the `team` skills only; `mine` adds `standup` beside them:

```text [/home/me/.claude]
skills/
  .mytool-manifest.json
  changelog -> /home/me/.local/state/mytool/store/team/live/changelog
  code-review -> /home/me/.local/state/mytool/store/team/live/code-review
  release-notes -> /home/me/.local/state/mytool/store/team/live/release-notes
```
::

## Hold updates with review

A **`review`** source (`update: "review"`) installs all its skills on its first sync. Commits that land afterward become **held updates** in `report.pending` until a sync passes `{ apply: "<id>" }`. After a later commit on `team`, the first call holds the change in `held.pending` and the second applies it in `applied.sources`.

```ts
import { type Source, sync, type SyncHost } from "skillrc/sync";

const hostFor = (sources: Source[]): SyncHost => ({
  ...host,
  load: async () => ({
    name: file,
    plan: { root: { file, agents: ["claude-code"], sources, forks: {}, hooks: [] }, sources, warnings: [] },
  }),
});

const review = hostFor([{ ...team, update: "review" }]);
const held = await sync(places, review);
const applied = await sync(places, review, { apply: "team" });
```

```json [Output]
[
  {
    "source": "team",
    "skill": "code-review",
    "reason": "review",
    "files": [
      "SKILL.md"
    ]
  }
]
```

```json [Output]
[
  {
    "id": "team",
    "kind": "git",
    "status": "updated",
    "changed": [
      "skills/code-review/SKILL.md"
    ],
    "pending": [],
    "edited": [],
    "added": [],
    "updated": [
      "code-review"
    ],
    "removed": [],
    "warnings": [],
    "from": "12d73bc9f2004f7d4c18749413dad95587f689d1",
    "to": "12d73bc9f2004f7d4c18749413dad95587f689d1"
  }
]
```

## CLI commands in messages

The library has no CLI, flags or exit codes. Its messages still name `<program> init`, `<program> sync`, `<program> merge <name>`, `<program> list`, `<program> diff <name>`, `<program> agents`, `--offline`, `--dry-run` and `--copy`. Provide them if you print its messages.

## Lock state commands

Wrap commands that edit `state.json` between syncs in `withSyncLock`; see [The sync lock](/concepts/sync#the-sync-lock).

```ts
import { withSyncLock } from "skillrc/sync";

await withSyncLock(places, "merge", async () => {
  // read state.json, change it, save it
});
```

## Next

- [MCP and hooks](/guide/definitions), add definitions to a source
- [How a sync works](/concepts/sync), store, dry runs and lock
- [`skillrc/sync`](/reference/sync), options, `SyncHost` and `Report`
