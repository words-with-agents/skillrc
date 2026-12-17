---
title: Brief a coding agent and test a sync
navigation.title: Coding agents
description: Brief coding agents in AGENTS.md and test sync code inside an isolated temporary home with node --test.
navigation.order: 7
icon: i-lucide-bot
---

Put these rules in `AGENTS.md` for coding agents working on your tool: where `SyncHost` and state live, which helpers edit configs, and how tests avoid the machine's agents.

## Add sync rules to AGENTS.md

```md [AGENTS.md]
## Sync

- skillrc runs the sync (`sync` from skillrc/sync). Our `SyncHost` is in `src/host.ts`; it reads
  the plan from `~/.config/mytool/mytool.json`.
- State is in `~/.local/state/mytool`: `state.json`, `last-run.json` and the store. Never edit them
  by hand; `loadState` and `saveState` do.
- Config edits go through `editConfigFile` or `setTomlTable`, never a whole-file write: the user and
  the agents edit the same files.
- Tests never touch the machine's agents. Every folder, HOME and git's config included, is a temp one.
```

## Test a sync in a temporary home

Point `HOME`, XDG, agent config and git config variables at a temporary folder, then pass a frozen `Places` inside it. Return a target under that temp home from `host.targets`. A local source (or bare git repo on disk) avoids the network.

```ts [isolated.test.ts]
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type LocalSource, sync, type SyncHost } from "skillrc/sync";

test("sync stays inside a temp home", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mytool-")));
  const home = join(root, "home");
  const sourceDir = join(root, "skills");
  mkdirSync(join(sourceDir, "standup"), { recursive: true });
  writeFileSync(join(sourceDir, "standup", "SKILL.md"), "---\nname: standup\ndescription: Standup\n---\nBody.\n");

  const prev = { ...process.env };
  Object.assign(process.env, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(home, ".cache"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  });

  try {
    const places = Object.freeze({ program: "mytool", state: join(root, "state"), config: join(root, "config") });
    const mine: LocalSource = { kind: "local", id: "mine", local: sourceDir, adopt: false, update: "auto", origin: "test.json" };
    const target = join(home, ".claude", "skills");
    const host: SyncHost = {
      load: async () => ({
        name: "test.json",
        plan: { root: { file: "test.json", agents: ["claude-code"], sources: [mine], forks: {}, hooks: [] }, sources: [mine], warnings: [] },
      }),
      targets: async () => [{ dir: target, agents: ["claude-code"] }],
      formerTargets: () => [],
      kinds: {},
      command: "mytool",
      version: "1.0.0",
    };

    const report = await sync(places, host);
    assert.equal(report.ok, true);
    assert.deepEqual(report.skills.added, ["standup"]);
    assert.equal(existsSync(join(target, "standup", "SKILL.md")), true);
  } finally {
    process.env = prev;
    rmSync(root, { recursive: true, force: true });
  }
});
```

```sh
node --test isolated.test.ts
```

```text [Output]
✔ sync stays inside a temp home (32.214817ms)
ℹ tests 1
ℹ suites 0
ℹ pass 1
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 350.214695
```

Shorten waits in tests with `<PROGRAM>_LOCK_WAIT_MS` and `<PROGRAM>_SYNC_TIMEOUT_MS`; see [Environment variables](/reference/api#environment-variables).

## Read these docs as Markdown

Every page has a raw Markdown copy at `/raw/<page>.md` (such as `/raw/guide/sync.md`) and an index at `/llms.txt`.

## Next

- [Run a sync](/guide/sync), wire a real `SyncHost` and plan
- [API reference](/reference/api), every environment variable and timeout
