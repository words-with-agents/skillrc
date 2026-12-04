# Deploy the docs site

In [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/), connect the repository to the `skillrc-docs` Worker. Use the repository root as the root directory so the build can use the workspace lockfile. Use Node.js 24 or later and the pnpm version pinned in the root `package.json`.

| Setting | Command |
| --- | --- |
| Build command | `pnpm --filter skillrc-docs build` |
| Deploy command | `pnpm --filter skillrc-docs run deploy` |

The D1 database and KV namespace that `vitehub deploy --host cloudflare` created are pinned by id in `nuxt.config.ts`, because Workers Builds builds from a clean checkout. The build detects Workers Builds and writes the `DB` and `KV` bindings to `docs/.output/server/wrangler.json`.

Configure a Workers Builds API token scoped to the target account with the permissions required to deploy the Worker **and** D1 Write (shown as **D1: Edit** when creating the token). The default build token does not have D1 Write. Use the workspace deploy command instead of the default `wrangler deploy`: the workspace script applies pending D1 migrations without prompting and uploads the Worker only if the migration command succeeds.

The public key of the ViteHub Console link is in `nuxt.config.ts`, under `nitro.cloudflare.wrangler.vars` as `VITEHUB_CONSOLE_KEY_CONSOLE_C213A3B6`. It is public, so it is not a secret. Do not put the private key on the Worker. Keep credentials out of the repository.
