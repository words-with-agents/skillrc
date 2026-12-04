---
title: Introduction to skillrc
description: skillrc writes coding agents' config files and syncs skills, hooks and MCP servers into them from git, npm and local folders.
navigation.order: 1
navigation.title: Introduction
icon: i-lucide-book-open
---

skillrc keeps several coding agents on the same skills, hooks and MCP servers. Your program says where they come from; skillrc fetches them, links each skill into every agent's skills folder, and writes each server and hook into the agent's own config file.

```ts
import { sync } from "skillrc/sync";

const report = await sync(places, host, { dryRun: true });
```

skillrc is a library with no CLI. It parses no arguments and reads no config file of its own. [fleetrc](https://github.com/words-with-agents/fleetrc) is the CLI built on it.

## Three entries

| Import | What it holds |
| --- | --- |
| `skillrc/io` | [Config files](/guide/config-files) and [fetching](/guide/fetching): JSON, JSONC and TOML edits that keep comments, git and npm fetches, the git cache, locks, tar, hashes, links |
| `skillrc/definitions` | [Definitions](/guide/definitions): hook and MCP server files, and their translation into each agent's format |
| `skillrc/sync` | [Sync](/guide/sync): the engine that runs a plan, and the state it keeps between runs |

Every function that reads or writes your program's files takes a `Places` first: your program's name and its folders. It comes from [fleethosts](https://github.com/words-with-agents/fleethosts). skillrc names no program of its own. Scratch files, records, git refs and environment variables all take your program's name.

The entries are built one file per module and marked free of side effects. A bundler that takes one helper from `skillrc/io` doesn't load the npm, tar and git code beside it.

Start with [Installation](/guide/installation), or read the [API reference](/reference/api).
