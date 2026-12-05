<h1><img src=".github/assets/logo.svg" alt="" height="28"> skillrc</h1>

<!-- automd:comark-badges packages=skillrc -->

[![npm version](https://comark-ui.onmax.me/badge.svg?source=npm-version&package=skillrc&label=skillrc&icon=npm)](https://www.npmjs.com/package/skillrc)
[![npm downloads](https://comark-ui.onmax.me/badge.svg?source=npm-downloads&package=skillrc&period=month&icon=npm)](https://www.npmjs.com/package/skillrc)
[![CI](https://comark-ui.onmax.me/badge.svg?source=github-actions&repository=words-with-agents%2Fskillrc&workflow=ci.yml&icon=github)](https://github.com/words-with-agents/skillrc/actions/workflows/ci.yml)
[![license: MIT](https://comark-ui.onmax.me/badge.svg?label=license&value=MIT)](./LICENSE)

<!-- /automd -->

[![docs](https://comark-ui.onmax.me/badge.svg?label=docs&value=skillrc.loadsheet.dev)](https://skillrc.loadsheet.dev)

A library that writes coding agents' config files and syncs skills, hooks and MCP servers into every agent from git, npm and local folders. It has no CLI and parses no arguments. [fleetrc](https://github.com/words-with-agents/fleetrc) is the CLI built on it.

[Docs](https://skillrc.loadsheet.dev) · [Installation](https://skillrc.loadsheet.dev/guide/installation) · [Config files](https://skillrc.loadsheet.dev/guide/config-files) · [Fetching](https://skillrc.loadsheet.dev/guide/fetching) · [Definitions](https://skillrc.loadsheet.dev/guide/definitions) · [Sync](https://skillrc.loadsheet.dev/guide/sync) · [API](https://skillrc.loadsheet.dev/reference/api) · [For agents](https://skillrc.loadsheet.dev/guide/agents)

## Install

```sh
npm install skillrc
```

Every function that reads or writes a program's own files takes a `Places`: the program's name and its folders. The library names no program; a caller passes its own. `Places` and `standardPlaces` come from [fleethosts](https://github.com/words-with-agents/fleethosts).

```ts
import { standardPlaces } from "fleethosts/places";

// { program: "mytool", state: "~/.local/state/mytool", config: "~/.config/mytool" }
const places = standardPlaces("mytool");
```

## `skillrc/io`

Edit config files that agents and users also write. A JSON, JSONC or TOML file keeps its comments, key order and layout outside the edited key. It also holds git and npm fetches, the git cache, locks, globs, tar archives, file hashes, and the links it makes in agents' folders.

```ts
import { editConfigFile } from "skillrc/io";

editConfigFile(places, "/home/me/.claude/settings.json", () => [
  { path: ["env", "MY_FLAG"], value: "1" },
]);
```

## `skillrc/definitions`

Read hook and MCP server definitions, and turn them into each agent's own format.

```ts
import { mcpEntries, parseMcpFile } from "skillrc/definitions";

const { servers, problems } = parseMcpFile(places, text);
const { entries } = mcpEntries("codex", servers);
```

## `skillrc/sync`

The sync engine. It fetches skills from git, npm and local folders and links them into each agent's folder. The caller gives it a `SyncHost`, which loads the plan from the caller's own config.

```ts
import { sync } from "skillrc/sync";

const report = await sync(places, host, { dryRun: true });
```

The library writes only when its caller asks.

### SKILL.md links

`skills` 1.10 finds no skill behind a `SKILL.md`, `skills.sh.json` or `.claude-plugin/*.json` that is a link leading out of the folder it searches (the base of the source's `skills` glob, or the source itself). Version 1.9 followed those links. The sync reports each one in a warning that names the file and the skill, and a git source that would lose its installed skills this way is an error that keeps them. To fix it, make the file a regular file, or link the whole skill folder.

## Redistributing

`skillrc/sync` bundles the [`skills`](https://www.npmjs.com/package/skills) package and the code it bundles with it. When you redistribute a standalone build that bundles `skillrc/sync`, include the package's `dist/third-party` directory alongside the resulting bundle. It holds the licenses and notices for the vendored code.

## License

MIT
