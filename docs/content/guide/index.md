---
title: Introduction
description: Choose the right skillrc entry for syncing skills, editing agent config files, or translating MCP and hook definitions.
navigation.order: 1
icon: i-lucide-book-open
---

skillrc is a library for syncing coding agents' skills, hooks and MCP servers from git, npm and local folders. It has no CLI, parses no arguments, and reads no config file of its own.

The package ships three **entries**, separate import paths with no root export, so you load only what you use.

```sh pm
pnpm add skillrc fleethosts
```

| Entry | Purpose | Guides | Reference |
| --- | --- | --- | --- |
| `skillrc/io` | Config editors, git and npm caches, archives, locks, links, hashes | [Config files](/guide/config-files), [Fetching](/guide/fetching) | [`skillrc/io`](/reference/io) |
| `skillrc/definitions` | MCP translators, hook validators and writers, Codex model budgets | [MCP and hooks](/guide/definitions) | [`skillrc/definitions`](/reference/definitions) |
| `skillrc/sync` | Sync engine, state, revisions, fork/merge helpers, team checks | [Run a sync](/guide/sync), [Coding agents](/guide/agents) | [`skillrc/sync`](/reference/sync) |

## When to use something else

- Use [fleetrc](https://github.com/words-with-agents/fleetrc) when you want a ready-made CLI.
- Import `skillrc/io` or `skillrc/definitions` alone when you only edit config files or translate definitions.

## Next

- [Quick start](/guide/installation), link a local skill in four steps
- [Run a sync](/guide/sync), build a plan and a host
- [API reference](/reference/api), `Places`, errors, variables and limits
