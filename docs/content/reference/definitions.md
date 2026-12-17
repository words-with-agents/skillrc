---
title: skillrc/definitions
description: API reference for MCP parsing, hook validation and writers, Codex model budgets, and every agent's config format.
navigation.order: 3
icon: i-lucide-plug
---

`skillrc/definitions` parses MCP server and hook files into plain objects without touching disk. See [Write MCP servers once and check hooks](/guide/definitions).

## MCP functions

```ts
const MCP_AGENTS = [
  "claude-code", "codex", "cursor", "gemini-cli", "github-copilot", "grok", "opencode",
] as const;
type McpAgent = (typeof MCP_AGENTS)[number];
type Template = ReadonlyArray<string | { env: string }>;
type McpServer = StdioServer | RemoteServer;

interface StdioServer {
  transport: "stdio";
  command: Template;
  args: Template[];
  env: Record<string, Template>;
  cwd?: Template;
  agents?: McpAgent[];
}

interface RemoteServer {
  transport: "http" | "sse";
  url: Template;
  headers: Record<string, Template>;
  agents?: McpAgent[];
}

function parseMcpFile(
  places: Places,
  text: string,
  file?: string,
): { servers: Record<string, McpServer>; problems: { server: string; message: string }[] };
function mcpEntries(
  agent: McpAgent,
  servers: Record<string, McpServer>,
): { entries: Record<string, Record<string, unknown>>; skipped: { server: string; message: string }[] };
function parseTemplate(text: string, where?: string): Template;
function templateText(template: Template): string;
function wholeReference(template: Template): string | undefined;
```

| Function | Behaviour |
| --- | --- |
| `parseMcpFile` | Valid `servers` in file order plus `problems`; throws `McpFileError` on invalid JSON or missing `mcpServers` (`file` default `"the MCP file"`) |
| `mcpEntries` | Formats `servers` for `agent`; puts unsupported servers in `skipped` |
| `parseTemplate` / `templateText` / `wholeReference` | Splits `${VAR}` templates (throws on defaults; `$NAME` is literal); serializes back; returns var name if whole template is one ref |

## Hook functions

`definitions` maps definition names to `HookEvents`.

```ts
const HOOK_DEF_AGENTS = ["claude-code", "codex", "grok", "gemini-cli", "cursor"] as const;
type HookDefAgent = (typeof HOOK_DEF_AGENTS)[number];
interface CodexSlot { name: string; event: string; index: number }

function parseHookFile(agent: HookDefAgent, text: string, file?: string): HookEvents;
function claudePluginFiles(places: Places, definitions: Record<string, HookEvents>): Record<string, string>;
function codexHooksWith(
  places: Places,
  current: unknown,
  desired: Record<string, HookEvents>,
  ordinals?: ReadonlyMap<string, ReadonlyMap<number, number>>,
): { file: Record<string, unknown>; changed: boolean; slots: CodexSlot[]; review: CodexSlot[] };
function grokHookFiles(places: Places, definitions: Record<string, HookEvents>): Record<string, string>;
function hookMark(places: Places): string;
```

| Function | Behaviour |
| --- | --- |
| `parseHookFile` | Validates events, handlers and allowed top-level keys (`description` for Claude Code/Codex; positive-integer `version` for Cursor); throws `HookFileError` (`file` default `"the hooks file"`) |
| `claudePluginFiles` | Returns `.claude-plugin/plugin.json` and `hooks/hooks.json`, or `{}` when empty |
| `codexHooksWith` | Updates Codex `hooks.json` without shifting other owners' groups; returns `{ file, changed, slots, review }`; throws `HookFileError` on invalid `current` |
| `grokHookFiles` / `hookMark` | Returns `<program>-<name>.json` files (throws `HookFileError` on bad name); returns `places.legacyHookMark` or `x-hook-owner:<program>` |

## `codexModelWith`

```ts
interface CodexModelDefaults {
  contextWindow?: number;
  autoCompact?: number;
  reasoning?: string;
  verbosity?: "low" | "medium" | "high";
  toolOutput?: number;
}

// not exported: shown for the shape
interface CatalogOverrides {
  context_window?: number | null;
  max_context_window?: number | null;
  auto_compact_token_limit?: number | null;
  default_reasoning_level?: string | null;
  default_verbosity?: string | null;
  truncation_policy?: { mode: string; limit: number };
}

interface CatalogModel extends CatalogOverrides {
  supported_reasoning_levels?: readonly { effort: string }[];
  support_verbosity?: boolean;
}

function codexModelWith<T extends CatalogModel>(
  model: T,
  defaults: CodexModelDefaults,
): Omit<T, keyof CatalogOverrides> & CatalogOverrides;
```

Copies one Codex catalog entry, setting `context_window` and `max_context_window` (`contextWindow`), `auto_compact_token_limit` (`autoCompact`), `default_reasoning_level` (`reasoning`), `default_verbosity` (`verbosity`), and `truncation_policy` (`toolOutput`, in tokens), leaving omitted fields unchanged. Throws `RangeError` for non-positive/non-integer budgets, `contextWindow` over model capacity, `autoCompact` over 90% of the window, or unsupported `reasoning`/`verbosity`.

## Per-agent MCP formats

Paths and keys below are defaults; `mcpEntries` does not know them, and a sync reads `host.kinds.<agent>.mcp`. Codex expands no variables: it maps `VAR: "${VAR}"` to `env_vars`, `Authorization: "Bearer ${VAR}"` to `bearer_token_env_var`, and whole-var headers to `env_http_headers`.

| Agent | Default file and key | Local / Remote shape | Reference | Skipped when |
| --- | --- | --- | --- | --- |
| `claude-code` | `~/.claude.json`, `mcpServers` | `type: "stdio"`, `command`, `args`, `env` / `type`, `url`, `headers` | `${NAME}` | Sets `cwd` |
| `codex` | `~/.codex/config.toml`, `mcp_servers` | `command`, `args`, `env`, `env_vars`, `cwd` / `url`, `bearer_token_env_var`, `env_http_headers` | none | SSE; var in `url`/`command`/`args`/`cwd`; mixed header (except `Bearer ${VAR}` in `Authorization`); env var not `"${<key>}"` |
| `cursor` | `~/.cursor/mcp.json`, `mcpServers` | `type: "stdio"`, `command`, `args`, `env` / `url`, `headers` | `${env:NAME}` | Sets `cwd` |
| `gemini-cli` | `~/.gemini/settings.json`, `mcpServers` | `command`, `args`, `env`, `cwd` / `httpUrl` (HTTP) or `url` (SSE), `headers` | `$NAME` (`${NAME}` before name chars) | — |
| `github-copilot` | `~/.copilot/mcp-config.json`, `mcpServers` | `type: "local"`, `command`, `args`, `env`, `cwd?`, `tools: ["*"]` / `type`, `url`, `headers`, `tools: ["*"]` | `${NAME}` | — |
| `grok` | `~/.grok/config.toml`, `mcp_servers` | `command`, `args`, `env`, `cwd` / `url`, `type: "sse"` (SSE), `headers` | `${NAME}` | Var in `cwd` |
| `opencode` | `opencode.json(c)`, `mcp.servers` (`mcp` deprecated) | `type: "local"`, `command: [cmd, ...args]`, `environment`, `cwd?` / `type: "remote"`, `url`, `headers` | `{env:NAME}` | SSE |

## Per-agent hook formats

All agents except Cursor use matcher groups (`{ matcher?, hooks: [...] }`).

| Agent | Handlers | `timeout` | Notes | Written to |
| --- | --- | --- | --- | --- |
| `claude-code` | `command`, `http`, `mcp_tool`, `prompt`, `agent` | s | Matcher groups | `~/.claude/skills/<program>/` |
| `codex` | `command`, `mcp_tool` | whole s | `onFailure`, `async`, `commandWindows`/`command_windows`, `additionalContextLimit`, `input` | Marked groups in `~/.codex/hooks.json` |
| `grok` | `command`, `http` | s (0 ok) | `matcher` may be a list | `~/.grok/hooks/<program>-<name>.json` |
| `gemini-cli` | `command` | ms | Groups take `sequential` | Marked groups in `~/.gemini/settings.json` |
| `cursor` | `command`, `prompt` | s | Scripts (no groups); `type` defaults to `command` | Marked scripts in `~/.cursor/hooks.json` |
