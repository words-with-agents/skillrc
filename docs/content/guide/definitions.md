---
title: Write MCP servers once and check hooks
navigation.title: MCP and hooks
description: Parse one mcp.json into each agent's server format, enforce secret references, check hook files, and pass both to a sync.
navigation.order: 5
icon: i-lucide-plug
---

`skillrc/definitions` parses text into plain objects without writing files. Write MCP servers once, validate agent-specific hooks, and hand both to [sync](/guide/sync) or your own writer.

## Before you start

- Build `places` with `standardPlaces("mytool")`; see [Quick start](/guide/installation).

::steps
### Write one mcp.json and translate it

An MCP file holds `mcpServers`. Local servers set `command` (`args`, `env`, `cwd` optional), while remote servers set `url` (`type` defaults to `"http"`, or `"sse"`; `headers` optional). Optional `agents` limits a server to named agents.

```json [/home/me/agent-config/mcp.json]
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}", "LOG_LEVEL": "info" }
    },
    "linear": {
      "type": "http",
      "url": "https://mcp.linear.app/mcp",
      "headers": { "Authorization": "Bearer ${LINEAR_TOKEN}" }
    }
  }
}
```

Call `parseMcpFile` for valid `servers` in file order plus `problems`. Call `mcpEntries("codex", servers)` for [each agent's format](/reference/definitions#per-agent-mcp-formats) (`entries`, shown below, and `skipped`), and write Codex or Grok tables with [`setTomlTable`](/guide/config-files#edit-a-toml-table-under-the-lock).

```ts
import { readFileSync } from "node:fs";
import { standardPlaces } from "fleethosts/places";
import { mcpEntries, parseMcpFile } from "skillrc/definitions";

const places = standardPlaces("mytool");
const text = readFileSync("/home/me/agent-config/mcp.json", "utf8");
const { servers, problems } = parseMcpFile(places, text, "mcp.json");
const { entries, skipped } = mcpEntries("codex", servers);
```

```json [Output]
{
  "github": {
    "command": "npx",
    "args": [
      "-y",
      "@modelcontextprotocol/server-github"
    ],
    "env": {
      "LOG_LEVEL": "info"
    },
    "env_vars": [
      "GITHUB_TOKEN"
    ]
  },
  "linear": {
    "url": "https://mcp.linear.app/mcp",
    "bearer_token_env_var": "LINEAR_TOKEN"
  }
}
```

### Keep secrets out of the file

Every header value must use a `${NAME}` reference with no default. Any `env` key containing `TOKEN`, `KEY`, `SECRET`, `PASSWORD` or `AUTH` (case-insensitive substring, so `AUTHOR` counts) follows the same rule. Plain `$HOME` is literal text; `${HOME:-/root}` is refused. Messages name the field, never its value.

> [!WARNING]
> `command`, `args`, `url` and `cwd` are not checked for secrets. A token written there lands in each agent's config in plain text.

### Check a hook file

Hooks are not translated. Each agent fires its own events and fields, so you write one file in that agent's format for that agent alone. Call `parseHookFile` to validate against [that agent's format](/reference/definitions#per-agent-hook-formats) or throw `HookFileError`.

```json [/home/me/agent-config/claude-hooks.json]
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "fmt", "timeout": 30 }] }
    ]
  }
}
```

```ts
import { readFileSync } from "node:fs";
import { parseHookFile } from "skillrc/definitions";

const text = readFileSync("/home/me/agent-config/claude-hooks.json", "utf8");
const events = parseHookFile("claude-code", text, "hooks.json");
```

```json [Output]
{
  "PostToolUse": [
    {
      "matcher": "Edit|Write",
      "hooks": [
        {
          "type": "command",
          "command": "fmt",
          "timeout": 30
        }
      ]
    }
  ]
}
```

### Hand definitions to a sync

Attach definitions under `files`: `mcp["*"]` targets every agent, and `agentHooks` keys files by agent id. Only root plan sources may provide them (both run commands), and an agent gets them only when `host.kinds` configures `mcp` or `agentHooks` for it (see [`AgentKinds`](/reference/sync#synchost-and-agentkinds)).

```ts
import type { LocalSource } from "skillrc/sync";

const file = "/home/me/.config/mytool/mytool.json";
const defs: LocalSource = {
  kind: "local",
  id: "defs",
  local: "/home/me/agent-config",
  adopt: false,
  update: "auto",
  origin: file,
  files: {
    mcp: { "*": "mcp.json" },
    agentHooks: { "claude-code": "claude-hooks.json", codex: "codex-hooks.json" },
  },
};
```
::

## Next

- [What skillrc owns](/concepts/ownership), entry hashes and hook marks
- [`skillrc/definitions`](/reference/definitions), functions and per-agent tables
- [Edit config files](/guide/config-files), write JSON, JSONC and TOML configs
