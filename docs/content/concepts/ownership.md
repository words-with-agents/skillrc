---
title: What skillrc owns
description: Learn how skillrc tracks owned links, config entry hashes, hook marks, file locks, and vendored skill conflicts.
navigation.order: 2
icon: i-lucide-shield-check
---

skillrc changes only links, config entries and hooks it recorded as its own. Hand-made or edited items stay untouched and are reported.

## Link manifests and foreign files

In each target folder, a **link manifest** (`<dir>/.<program>-manifest.json`) lists every link or copy skillrc made. Later syncs replace or prune only recorded links, leaving foreign entries untouched with a warning. A corrupt manifest starts fresh with a warning and leaves unverified links alone unless they already match.

## Entry hashes and `decideEntry`

For each merged config entry, skillrc stores an **entry hash**: the sha256 of canonical key-sorted JSON (`hashValue`). On later syncs, `decideEntry({ file, key, current, record, desired })` picks one of ten **actions**.

| Action | Current | Record | Desired | Result |
| --- | --- | --- | --- | --- |
| `write` | absent | none | set | Write entry, store hash |
| `keep` | matches hash | set | equals current | Write nothing, keep record |
| `update` | matches hash | set | differs | Overwrite entry, store hash |
| `prune` | matches hash | set | absent | Remove entry, drop record |
| `re-add` | absent | set | set | Write entry again, store hash |
| `forget` | absent | set | absent | Drop stale record |
| `hold` | differs | set | absent or differs | Keep manual edit (`entries.held`) |
| `adopt` | equals desired | none or differs | equals current | Record ownership, write nothing |
| `foreign` | present | none | absent or differs | Leave untouched (`entries.foreign`) |
| `none` | absent | none | absent | Do nothing |

Deleting a held entry lets the next sync write the manifest value again (`re-add`).

## Hook ownership marks and Codex slots

In [shared hook files](/reference/definitions#per-agent-hook-formats) (Codex, Gemini CLI, Cursor), skillrc tags each group or script with an **ownership mark**: `x-hook-owner:<program>`, or `places.legacyHookMark` when set, holding the definition name.

Codex keys approval by group position in `~/.codex/hooks.json`, so `codexHooksWith` never moves other owners' groups. Removed groups become empty placeholders (`{ [mark]: "", hooks: [] }`) until reused, while trailing placeholders drop. Groups written new or changed in that call return under `review`, because Codex skips them until the user approves them in `/hooks`.

## The file lock

Before editing JSON, JSONC or TOML, skillrc takes a **file lock** at `<file>.lock` with `mkdir`. Locks older than 10 seconds (`staleMs`) break as stale. Edits write a temp file and rename it only while the target matches what was read (`replaceIfUnchanged`). Symlinks edit at their target; dangling symlinks set `error`.

## Vendored skills, forks and conflicts

A **vendored skill** comes from a `git`, `npm` or `index` source in the store. Local edits make `sync` keep your copy and hold upstream changes in `report.pending` (`reason: "edited"`). A **fork** moves a vendored git skill into your **personal source** (the first `clone` or `local` source with `adopt: true`, or else the first `clone`) via `forkSkill` and records its upstream base.

A **conflict** occurs when `mergeSkill` clashes on an edited copy or fork, writing `<<<<<<< local` / `>>>>>>> upstream` markers (or `<file>.upstream` files) into the live copy. Later syncs hold unresolved conflicts until you clear them and re-run `mergeSkill`.

When `code-review/SKILL.md` changes both locally and upstream on the same lines, syncing and merging returns `merged`, `revisions` and markers in `SKILL.md`.

```ts
import { standardPlaces } from "fleethosts/places";
import { type GitSource, loadState, mergeSkill, skillRevisions, sync, type SyncHost, withSyncLock } from "skillrc/sync";

const places = standardPlaces("mytool");
const team: GitSource = {
  kind: "git", id: "team", git: "https://github.com/acme/skills.git",
  update: "auto", origin: "mytool.json",
};
const host: SyncHost = {
  load: async () => ({
    name: "mytool.json",
    plan: { root: { file: "mytool.json", agents: ["claude-code"], sources: [team], forks: {}, hooks: [] }, sources: [team], warnings: [] },
  }),
  targets: async () => [{ dir: "/home/me/.claude/skills", agents: ["claude-code"] }],
  formerTargets: () => [],
  kinds: {},
  command: "mytool",
  version: "1.0.0",
};

const report = await sync(places, host);
const { plan } = await host.load({ offline: false, dryRun: false, signal: new AbortController().signal, warnings: [] });
const merged = await withSyncLock(places, "merge", () =>
  mergeSkill(places, plan, "code-review", {
    editForks: () => ({ file: "mytool.json", push: false, check() {}, save() {} }),
  }),
);
const revisions = skillRevisions(loadState(places));
```

```json [Output]
{
  "merged": [],
  "conflicts": [
    "SKILL.md"
  ],
  "into": "/home/me/.local/state/mytool/store/team/live/code-review"
}
```

```json [Output]
[
  {
    "name": "Changelog",
    "source": {
      "id": "team",
      "kind": "git"
    },
    "status": "current",
    "installed": "fef6f9a75863ab9ee382d50b4712ec1f3aa5b671",
    "upstream": "fef6f9a75863ab9ee382d50b4712ec1f3aa5b671"
  },
  {
    "name": "code-review",
    "source": {
      "id": "team",
      "kind": "git"
    },
    "status": "conflict",
    "installed": "fef6f9a75863ab9ee382d50b4712ec1f3aa5b671",
    "upstream": "fef6f9a75863ab9ee382d50b4712ec1f3aa5b671",
    "conflicts": [
      "SKILL.md"
    ]
  }
]
```

```md [/home/me/.claude/skills/code-review/SKILL.md]
---
name: code-review
description: Review a change before it merges
---
Read the diff, then list what would break.
Say which tests cover it.
Name the riskiest file first.

Check the tests too.

Check the docs too.

<<<<<<< local
Mine: name the risky file first.
=======
Link each change to its pull request.
>>>>>>> upstream
```

## Related

- [Edit config files](/guide/config-files)
- [How a sync works](/concepts/sync)
- [`skillrc/sync`](/reference/sync)
