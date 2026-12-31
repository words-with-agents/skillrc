# Structure of the docs

Each page under `docs/content/` has one job and a budget. Keep a page to both when you edit it, and add a row here before you add a page.

## The reader

A developer who builds a CLI or a tool on skillrc, and the coding agent that writes that code. In the first hour they find out which of the three entries they need, install the package, and see one sync link a skill from a local folder into an agent's folder. In the first week they write a `SyncHost` for their own config format, print a `Report` to their users, edit JSONC and TOML config files, turn one MCP definition into each agent's format, and look up signatures, limits and the messages that do not state their own fix.

## Pages

Budget is the page's prose words, outside code blocks and tables. A quick start or a guide shows its first code within 160 words. A fact is stated on one page, and the other pages link to it. Output on a page is output of a real run.

Site total: at most 6,000 words of prose and tables. Code blocks and output are outside it. A new row or sentence takes the place of one that leaves.

The sidebar has three sections, the folders `guide/`, `concepts/` and `reference/`, in that order. The docs layer shows the first page of a section as the section's own row. A guide holds a task, a concept page holds how the engine behaves, and the reference holds every signature, option and limit once.

| Page | Kind | Title | Budget | Holds |
| --- | --- | --- | --- | --- |
| `index.md` | home | skillrc | 100 | The hero (prompt, install, the sync from a local folder with its captured output) and three cards, one per entry. Not the sync from `https://github.com/acme/skills.git`: no reader can reproduce it. |
| `guide/index.md` | entry | Introduction | 150 | What skillrc is, the three entries in one table, when to use something else, the install command, and the link to the quick start. No example. |
| `guide/installation.md` | quick start | Quick start | 300 | The prompt to paste, Node 22.20, then four steps from `pnpm add` to a skill from a local folder linked into `~/.claude/skills`, with the printed result, the folder listing as captured and the second run. |
| `guide/sync.md` | guide | Run a sync | 405 | Build a plan, write a host, preview with a dry run, run it, read `ok`, `errors` and `warnings`, hold updates with `review` (a first sync installs everything; only a commit that lands after it is held, then applied with `apply`), and name the commands the messages ask for. `withSyncLock` for a command of your own. |
| `guide/config-files.md` | guide | Edit config files | 310 | Change one key in a JSON or JSONC file with the result it returns, the forms of a key edit, read without writing, a TOML table under the lock. |
| `guide/definitions.md` | guide | Write MCP servers once and check hooks | 330 | One `mcp.json` turned into each agent's entry, the secrets rule, a checked hook file (a hook file is in one agent's own format and is not translated), and how a source hands both to a sync. |
| `guide/fetching.md` | guide | Fetch from git and npm | 300 | `fetchClone` and `fetchNpm` on their own: the call, what comes back, offline use, and what is left out of a checkout (`collisions`, `refused`, `submodules` described without output until a run captures a non-empty one). |
| `guide/agents.md` | guide | Brief a coding agent and test a sync | 200 | The `AGENTS.md` lines for a program built on skillrc, a sync test in a temporary home that runs with `node --test`, and the Markdown copies of these pages. |
| `concepts/sync.md` | concept | How a sync works | 510 | The steps of one sync in order with one flow, the store, how working clones, `index` sites, npm tarballs and fork repositories are fetched together, when an index's archives and which files of a repository are downloaded, shadowing, what a dry run does instead, the state folder and its recovery, and the sync lock with its stale rules. |
| `concepts/ownership.md` | concept | What skillrc owns | 430 | The contract: skillrc changes only what it recorded as its own. Link manifests and foreign files, entry hashes and the ten `decideEntry` actions, hook ownership marks and Codex's slot placeholders, the file lock, and a skill edited here and changed upstream: the captured run on `code-review` ends in `status: "conflict"` with markers in `SKILL.md`. |
| `reference/api.md` | reference | API reference | 140 | One line per entry with the link to its page (no second table of what each holds), `Places`, the error classes, every environment variable, and every timeout and size cap as a literal value, the sync timeout among them. One sentence says the type declarations list the rest. |
| `reference/io.md` | reference | `skillrc/io` | 220 | Config editors, TOML and JSON helpers, the git cache, npm and tar readers, locks, entries, links, files and hashes (`fileStamp`, `hashDir`, `changedFiles`, `readJson`, `writeJson`), paths and names (`expandPath`, `tildify`, `xdgDir`, `globFilter`, `globBase`, `nameKey`, `sourceIdProblem`): signature, one line, options table, what it returns and throws. |
| `reference/definitions.md` | reference | `skillrc/definitions` | 190 | The MCP and hook functions and `codexModelWith`, then per agent: the MCP file, key and entry shape, the reference syntax, the hook handler types, where hooks go, what is skipped. |
| `reference/sync.md` | reference | `skillrc/sync` | 250 | `sync` and its options, `Plan`, the five source kinds, every `SyncHost` member, `AgentKinds`, every `Report` field and status value, state and revisions, `withSyncLock`, the edit functions (`forkSkill`, `mergeSkill`, `adoptSkill`, `diffSkill`, `diffPending`, `diffEntry`, `conflictLines`, `forkLines`) by the command each serves, the team URL checks, and the names re-exported from `skills`. |
| `reference/troubleshooting.md` | reference | Troubleshooting | 330 | Six literal messages that do not state their own fix, each as a heading with cause and fix in 50 to 100 words: the missing root export, the lock held, JSON with comments and a missing file, TOML written inline, an npm range, and `has never been fetched and --offline is set`. |

## What the docs leave out

| Kind of fact | Why |
| --- | --- |
| A second copy of a fact | Each fact has one page and the others link to it. |
| Messages that state their own fix | The reader has the message. Troubleshooting holds the ones that do not. |
| Helper exports only the engine calls, and parameters only the engine or its tests pass | The type declarations list them. The reference says so once. |
| Type aliases that restate a shape | The table of the shape is enough. |
| Cache and store internals, and how the package is bundled | No effect a caller can act on. |
| Facts about other programs that no run proves | The docs state what skillrc does. |
| Options that serve one program's `init`, trivial predicates, limits no user reaches | The type declarations list them. |
| Output of a run nobody made | The page shows the call without output until someone captures the run. |
