---
title: Troubleshooting
description: Diagnose and fix six skillrc error messages whose causes and workarounds are not stated in the error text.
navigation.order: 5
icon: i-lucide-circle-alert
---

Six messages whose causes or fixes are not stated in the error text.

## `No "exports" main defined`

`skillrc` defines only subpath exports in `package.json`. Importing `"skillrc"` fails in Node and bundlers.

Import from the entry you need instead: `"skillrc/io"`, `"skillrc/definitions"`, or `"skillrc/sync"`.

```ts
import { sync } from "skillrc/sync";
```

## `another <program> sync is running`

A live process holds `<state>/sync.lock`. Calling `sync` throws `LockHeldError`, while `withSyncLock` throws `UserError` after 10 seconds. A lock from another host or container stays held until two hours old (`LOCK_MAX_AGE_MS`).

Wait for it, run `{ dryRun: true }` (takes no lock), or check `syncRunning(places)`. Dead local locks break automatically.

## `it is not valid JSON` and `does not exist`

`editConfigFile` and `readConfigFile` parse non-`.jsonc` files as strict JSON, rejecting comments and trailing commas. Missing files are also skipped by `editConfigFile` unless you opt in.

Pass `{ format: "jsonc" }` to allow comments in `.json` files, and `{ create: true }` to create missing files from `{}`.

```ts
import { standardPlaces } from "fleethosts/places";
import { editConfigFile } from "skillrc/io";

const places = standardPlaces("mytool");
editConfigFile(
  places,
  "/home/me/settings.json",
  () => [{ path: ["theme"], value: "dark" }],
  { format: "jsonc", create: true },
);
```

## `is written inline` and `is written with dotted keys`

`setTomlTable` edits only header-form `[<table>.<name>]` blocks so other tables and comments never move. It refuses inline tables and dotted keys.

Rewrite the entry as a `[mcp_servers.<name>]` header table (with `[mcp_servers.<name>.env]` subtables), then retry.

## `no version or tag`

`fetchNpm` accepts `name`, an exact `name@version`, or a dist-tag (`name@tag`). It does not resolve semver ranges such as `^2`.

Pin an exact version (`@acme/skills@2.1.0`) or pass a dist-tag (`@acme/skills@latest`).

## `has never been fetched and --offline is set`

`fetchClone` with `offline: true` or `readOnly: true` (including an offline dry run) found no cache entry for that URL and ref. Using `readOnly` emits this same message even without `--offline`.

Run `fetchClone` or a real `sync` online once without `offline` or `readOnly`.
