---
title: skillrc
description: Write coding agents' config files and sync skills, hooks and MCP servers into every agent from git, npm and local folders.
layout: home
seo.title: skillrc · Sync skills and MCP servers into every agent
---

::skillrc-hero
# Give every coding agent the same skills

List where your skills, hooks and MCP servers live. The library fetches them, links each skill into every agent, and merges configs in place.

#agents
```text
Use skillrc to sync our skills into each agent’s configuration following https://skillrc.wordswithagents.com/guide/sync
```

#humans
```sh pm
pnpm add skillrc fleethosts
```

#code
```ts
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

#output
```text [Output]
true [ 'standup' ]
```
::

## Three entries

skillrc has no CLI. Pass your program's name and folders so it writes under that name only.

::card-group
:::card{title="skillrc/io" icon="i-lucide-file-cog" to="/guide/config-files"}
Edit JSON, JSONC and TOML files, fetch, lock
:::

:::card{title="skillrc/definitions" icon="i-lucide-plug" to="/guide/definitions"}
Parse MCP servers and hooks per agent
:::

:::card{title="skillrc/sync" icon="i-lucide-refresh-cw" to="/guide/sync"}
Sync sources, link skills, merge configs, keep state
:::
::

A dry run writes only to a scratch folder and fails where a real run would.
