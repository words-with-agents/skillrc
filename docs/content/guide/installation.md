---
title: Quick start
description: Install skillrc with fleethosts and link a local skill folder into Claude Code in four steps.
navigation.order: 2
icon: i-lucide-download
---

Link a local skill folder into `~/.claude/skills` and inspect what skillrc writes on the first and second runs.

```text
Set up skillrc to sync a local skills folder into Claude Code following https://skillrc.wordswithagents.com/guide/installation
```

## Before you start

- Node 22.20 or later (`engines.node >= 22.20.0`).
- `git` on `PATH` when you add git sources.

::steps
### Install skillrc and fleethosts

```sh pm
pnpm add skillrc fleethosts
```

`fleethosts` provides `standardPlaces`, which builds **places**: your program's name with its absolute `state` and `config` folders. Every file function in skillrc takes `places` first. It names records, locks, git refs and variables after `places.program`.

### Create a local skill folder

Make `/home/me/skills/standup/SKILL.md`:

```md [/home/me/skills/standup/SKILL.md]
---
name: standup
description: Write my standup note
---
Three lines: done, next, blocked.
```

### Write a sync script

Create `sync.ts` to link `/home/me/skills` into `/home/me/.claude/skills`:

```ts [sync.ts]
import { homedir } from "node:os";
import { join } from "node:path";
import { standardPlaces } from "fleethosts/places";
import { type LocalSource, sync, type SyncHost } from "skillrc/sync";

const places = standardPlaces("mytool");
const mine: LocalSource = {
  kind: "local", id: "mine", local: join(homedir(), "skills"),
  adopt: false, update: "auto", origin: "sync.ts",
};
const host: SyncHost = {
  load: async () => ({
    name: "sync.ts",
    plan: {
      root: { file: "sync.ts", agents: ["claude-code"], sources: [mine], forks: {}, hooks: [] },
      sources: [mine],
      warnings: [],
    },
  }),
  targets: async () => [{ dir: join(homedir(), ".claude/skills"), agents: ["claude-code"] }],
  formerTargets: () => [],
  kinds: {},
  command: "mytool",
  version: "1.0.0",
};

const report = await sync(places, host);
console.log(report.ok, report.skills.added);
```

### Run it and inspect the folder

```sh
node sync.ts
```

You see:

```text [Output]
true [ 'standup' ]
```

`/home/me/.claude/skills` now holds the link and skillrc's manifest:

```text [/home/me/.claude/skills]
.mytool-manifest.json
standup -> /home/me/skills/standup
```

Run `node sync.ts` again. Nothing changes, so `added` is empty:

```text [Output]
true []
```
::

## Next

- [Run a sync](/guide/sync), add git sources, dry runs and `review` updates
- [Edit config files](/guide/config-files), update JSON, JSONC and TOML settings in place
- [How a sync works](/concepts/sync), follow the eight stages, store and sync lock
