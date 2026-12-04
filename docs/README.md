# Deploy the docs site

In [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/), connect the repository to the `skillrc-docs` Worker. Use the repository root as the root directory so the build can use the workspace lockfile. Use Node.js 24 or later and the pnpm version pinned in the root `package.json`.

| Setting | Command |
| --- | --- |
| Build command | `pnpm --filter skillrc-docs build` |
| Deploy command | `pnpm --filter skillrc-docs run deploy` |

Before the first build, create or locate the `skillrc-docs` D1 database and KV namespace. Set their IDs in the Workers Builds environment as `SKILLRC_DOCS_D1_ID` and `SKILLRC_DOCS_KV_ID`. The build detects Workers Builds and writes the `DB` and `KV` bindings to `docs/.output/server/wrangler.json`.

Configure a Workers Builds API token scoped to the target account with the permissions required to deploy the Worker **and** D1 Write (shown as **D1: Edit** when creating the token). The default build token does not have D1 Write. Use the workspace deploy command instead of the default `wrangler deploy`: the workspace script applies pending D1 migrations without prompting and uploads the Worker only if the migration command succeeds.

Set the Console public key as a **Worker runtime secret** named `VITEHUB_CONSOLE_KEY_<NAME>`, using the name and public value from ViteHub Console setup. Do not put the private key on the Worker. Keep credentials out of the repository.
