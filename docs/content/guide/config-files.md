---
title: Edit config files
description: Edit one key in a JSON, JSONC or TOML config file while preserving comments, order, layout and file permissions.
navigation.order: 4
icon: i-lucide-file-cog
---

Agents store settings in JSON, JSONC and TOML files that users edit by hand. `editConfigFile` updates a JSON or JSONC file in one call while keeping comments, key order, layout, BOM, `\r\n` endings and file mode; `setTomlTable` edits TOML tables in strings while keeping comments, key order and `\r\n` endings.

## Before you start

- Build `places` with `standardPlaces("mytool")`; see [Quick start](/guide/installation).

::steps
### Edit a JSON or JSONC file

Call `editConfigFile(places, file, plan, options?)` to read a file under a [file lock](/concepts/ownership#the-file-lock). It passes the parsed object (or `undefined` when missing) to `plan`. Decide inside `plan` so no other write slips in; returning `[]` writes nothing. Paths ending in `.jsonc` parse as JSONC (comments and trailing commas allowed). Other paths parse as strict JSON unless you set `format`.

```ts
import { standardPlaces } from "fleethosts/places";
import { editConfigFile } from "skillrc/io";

const places = standardPlaces("mytool");
const result = editConfigFile(
  places,
  "/home/me/.claude/settings.json",
  () => [{ path: ["env", "MYTOOL_HOME"], value: "/home/me/.config/mytool" }],
  { create: true },
);
```

This returns `result` and creates `/home/me/.claude/settings.json`.

```json [Output]
{
  "changed": true
}
```

```json [/home/me/.claude/settings.json]
{
  "env": {
    "MYTOOL_HOME": "/home/me/.config/mytool"
  }
}
```

New keys follow their neighbours' layout: one-line objects stay inline and multi-line objects match indentation. The library reparses and verifies the value before writing. Editing `/home/me/settings.jsonc` keeps its comment intact.

```jsonc [/home/me/settings.jsonc]
{
  "theme": "dark", // mine
  "mcpServers": {}
}
```

```ts
import { editConfigFile } from "skillrc/io";

// Uses `places` from above.
const result = editConfigFile(places, "/home/me/settings.jsonc", () => [
  { path: ["mcpServers", "github"], value: { command: "npx" } },
]);
```

```jsonc [/home/me/settings.jsonc]
{
  "theme": "dark", // mine
  "mcpServers": {
    "github": {
      "command": "npx"
    }
  }
}
```

The call never throws for an uneditable file. Check `result.changed`, `result.skipped` (retryable) and `result.error` (uneditable); see [Config editors](/reference/io#config-editors) for options.

### Choose a key edit form

| Edit | Effect |
| --- | --- |
| `{ path, value }` | Sets `value` and creates missing parent objects |
| `{ path, value: undefined }` | Removes the key, its lines and trailing comment |
| `{ path, item, value }` | Replaces `item`; `item === length` appends |
| `{ path, item, value: undefined }` | Removes `item` |
| `{ path, item, insert: true, value }` | Inserts `value` before `item` |

### Read without writing

Call `readConfigFile(file, format?)` for `{ root }`, `{ error }` on invalid text, or `{}` when missing. `valueAt(root, path)` walks the path and returns the value there, `servers` in the example below, or `undefined` at the first missing key.

```ts
import { readConfigFile, valueAt } from "skillrc/io";

const { root } = readConfigFile("/home/me/.claude.json");
const servers = valueAt(root, ["mcpServers"]);
```

```json [Output]
{
  "github": {
    "command": "npx",
    "args": [
      "-y",
      "github-mcp"
    ]
  }
}
```

### Edit a TOML table under the lock

Call `setTomlTable` to edit header-form `[<table>.<name>]` tables on strings; it returns `{ text }` or `{ refused }`. Resolve symlinks with `realpathSync`, lock with `lockFile`, keep the mode, and write with `replaceIfUnchanged`.

```toml [/home/me/.codex/config.toml]
# my settings
model = "gpt-5"

[mcp_servers.docs] # mine
command = "docs-mcp"
```

```ts
import { lstatSync, realpathSync, statSync } from "node:fs";
import { lockFile, readText, replaceIfUnchanged, setTomlTable } from "skillrc/io";

// Uses `places` from above.
const server = { command: "npx", args: ["-y", "github-mcp"] };
const file = "/home/me/.codex/config.toml";
const target = lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()
  ? realpathSync(file)
  : file;
const release = lockFile(target);
if (release) {
  try {
    const before = readText(target);
    const edited = setTomlTable(places, before ?? "", "mcp_servers", "github", server);
    if ("refused" in edited) throw new Error(edited.refused);
    if (edited.text !== (before ?? "")) {
      const mode = before === undefined ? 0o600 : statSync(target).mode & 0o7777;
      replaceIfUnchanged(places, target, before, edited.text, mode);
    }
  } finally {
    release();
  }
}
```

```toml [/home/me/.codex/config.toml]
# my settings
model = "gpt-5"

[mcp_servers.docs] # mine
command = "docs-mcp"

[mcp_servers.github]
command = "npx"
args = [ "-y", "github-mcp" ]
```

See [TOML and JSON helpers](/reference/io#toml-and-json-helpers) for `readTomlTable`, `manageTomlString` and `editJsonText`.
::

## Next

- [What skillrc owns](/concepts/ownership), locks and entry hashes
- [`skillrc/io`](/reference/io), config, TOML and JSON reference
- [Troubleshooting](/reference/troubleshooting), strict-JSON comments and inline TOML
