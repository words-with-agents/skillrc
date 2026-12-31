# skillrc

skillrc is the library that writes coding agents' config and syncs skills, hooks and MCP servers into them. It has three entries, one per folder of `src/`: `skillrc/io` (config edits that keep comments and order, git and npm fetches, the git cache, locks, globs, tar, hashes, files and trees, links), `skillrc/definitions` (MCP and hook definition parsing and per-agent translation) and `skillrc/sync` (the sync engine). It has no CLI; [fleetrc](https://github.com/words-with-agents/fleetrc) is the CLI built on it. `docs/` is the docs site (skillrc.wordswithagents.com), a separate Nuxt app on ViteHub Docs.

## Rules

- The library never names its caller. Every function that writes beside the user's files or reads a program's folders takes a frozen `Places` as its first argument, and every name the library writes (scratch files, records, git refs, `<PROGRAM>_*` variables) comes from it. `test/core-boundary.test.ts` checks that no built file names fleetrc or loadsheet, that each folder of `src/` imports nothing outside the three, and that `src/` holds only them.
- Child processes and `Places` belong to [fleethosts](https://github.com/words-with-agents/fleethosts): import `exec`, `git`, `withExecSignal`, `stopAll` from `fleethosts/exec` and `Places`, `standardPlaces`, `placePaths`, `envName` from `fleethosts/places`. There is one child-process registry, so never copy them here.
- `"sideEffects": false` and one built file per source module let a bundler take one helper without the npm, tar and git code. `test/light-imports.test.ts` lists what fleetrc's session hook imports and checks that it loads none of that code.
- `jsonc-parser`, `smol-toml` and `tar` stay external runtime dependencies. `skills` and what it bundles (`nostics`, `yaml`) are vendored into `dist/vendor`, with their notices in `dist/third-party`. `skills` has no fetch option, so `tsdown.config.ts` binds the vendored copy's `fetch` and `AbortSignal` to `src/sync/skills-fetch.ts`. A sync scopes that `fetch` to one source with `withSkillsFetch`.
- The library writes only when its caller asks. A dry run writes nothing and fails where the run would.
- `docs/` is a separate Nuxt app with its own style. The root lint and format skip it; its build and Vite Doctor check it.
- **No backwards compatibility.** When a format, flag, name or behaviour changes, delete the old one in the same change: no alias, fallback, migration, redirect or deprecation period, and no comment, test or doc about what it used to be. Code that reads the user's installed framework version or another tool's current format is not compatibility code.

## Easy to break

- A new entry needs three edits: `exports` in `package.json`, `entry` in `tsdown.config.ts` and `CORE` in `test/core-boundary.test.ts`.
- The tests import the built entries by self-reference (`skillrc/io`, `skillrc/sync`), so build before you test.
- `test/sync-engine.test.ts` runs real git against local repositories; give it its time.
- The docs pages (`docs/content`) quote signatures, defaults and error messages from `src/`. A change to one changes those pages.

## Quick checks

| Change                        | Command                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------- |
| One module                    | `pnpm build && pnpm test run test/<name>.test.ts`                                   |
| Package boundary and imports  | `pnpm build && pnpm test run test/core-boundary.test.ts test/light-imports.test.ts` |
| Lint and format changed files | `vp check --fix <files>`                                                            |
| Lint, format and types        | `pnpm check`                                                                        |
| Everything before a PR        | `pnpm ready`                                                                        |
| Docs site                     | `pnpm --filter skillrc-docs build`                                                  |
| Vite Doctor, strict           | `pnpm check:doctor`                                                                 |

## Conventions

- Comments say why, never what.
- A `catch` that swallows an error says why in one line.
- A fallback needs a caller that produces that input.
- If a change contradicts a statement in a doc, fix that statement in the same commit. Docs describe the current state.
- `docs/STRUCTURE.md` lists every docs page with its kind, its word budget and what it holds. Read it before you add or move a page, and keep a fact on the one page that holds it.
