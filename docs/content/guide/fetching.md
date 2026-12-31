---
title: Fetch from git and npm
description: Fetch git repositories through a local cache and unpack verified npm packages without running install scripts.
navigation.order: 6
icon: i-lucide-download-cloud
---

Call `fetchClone` and `fetchNpm` from `skillrc/io` outside the sync engine. Both cache downloads for repeat and offline runs.

## Before you start

- Build `places` with `standardPlaces("mytool")`; see [Quick start](/guide/installation).
- Put `git` on `PATH` for `fetchClone`.

::steps
### Fetch a git repository

Call [`fetchClone`](/reference/io#git-cache) to check out `ref` (or the default branch when `undefined`) into a cache `root`. Keep `root` on one operating system: a checkout omits the paths its OS cannot write, and a cache hit reuses that checkout. Pass `{ skillsOnly: true }` when you read only the skills of a large repository: the other files are not downloaded.

```ts
import { placePaths, standardPlaces } from "fleethosts/places";
import { fetchClone, gitUrl } from "skillrc/io";

const places = standardPlaces("mytool");
const clone = await fetchClone(places, gitUrl("acme/skills"), "main", `${placePaths(places).cache()}/git`);
```

```json [Output]
{
  "dir": "/home/me/.local/state/mytool/cache/git/f4199c764a8d0e7c",
  "commit": "982df746f9e52bedf49a44121110a8a0b48af8d1",
  "collisions": [],
  "refused": [],
  "submodules": [],
  "repo": "/home/me/.local/state/mytool/cache/git/f4199c764a8d0e7c.git"
}
```

### Work offline and check URLs

Pass `{ offline: true }` to reuse the cached commit, or `{ readOnly: true }` to run no `git`. Both throw `UserError` if never fetched. Pass `check(url, cwd)` to reject URLs before fetching, which disables git HTTP redirects. After a new commit lands upstream, `fetched` includes `previous`.

```ts
import { placePaths } from "fleethosts/places";
import { fetchClone, gitUrl } from "skillrc/io";

// Uses `places` from above.
const root = `${placePaths(places).cache()}/git`;
const url = gitUrl("acme/skills");
const offline = await fetchClone(places, url, "main", root, { offline: true });
const fetched = await fetchClone(places, url, "main", root);
const readOnly = await fetchClone(places, url, "main", root, { readOnly: true });
```

```json [Output]
{
  "dir": "/home/me/.local/state/mytool/cache/git/f4199c764a8d0e7c",
  "commit": "c4e798635ffa75cb645cafa129cb5fbb06a2eb4b",
  "collisions": [],
  "refused": [],
  "submodules": [],
  "repo": "/home/me/.local/state/mytool/cache/git/f4199c764a8d0e7c.git",
  "previous": "982df746f9e52bedf49a44121110a8a0b48af8d1"
}
```

### Handle paths left out of a checkout

- `collisions`: for paths differing only in case or Unicode form, the cache keeps the first in byte order and lists the rest on every OS.
- `refused`: lists `.git` variants and paths Windows cannot write (`aux.txt`, trailing dots) on every OS. Checkouts omit `.git` variants on every OS and Windows-only names on Windows only.
- `submodules`: git submodule paths are listed here and stay empty.

### Download an npm package

Call [`fetchNpm`](/reference/io#npm-and-archives) to unpack `name`, `name@version` or `name@tag` (`latest` default) without install scripts and return `{ dir, version, packageKey }`. Ranges such as `^2` fail, and cached exact versions skip the network. See [Limits and timeouts](/reference/api#limits-and-timeouts) for size and deadline caps.

```ts
import { placePaths } from "fleethosts/places";
import { fetchNpm } from "skillrc/io";

// Uses `places` from above.
const cacheRoot = `${placePaths(places).cache()}/npm`;
const { dir, version } = await fetchNpm(places, "@acme/skills@2.1.0", undefined, cacheRoot);
```

```json [Output]
{
  "dir": "/home/me/.local/state/mytool/cache/npm/036b43b16792c643378e95923ed2f4cc78e800de141b764aeea70d47580396df/@acme+skills@2.1.0",
  "version": "2.1.0"
}
```
::

## Next

- [Run a sync](/guide/sync), wire git and npm sources into a plan
- [`skillrc/io`](/reference/io), git helpers, archive readers and capped fetch
- [Troubleshooting](/reference/troubleshooting), npm ranges and offline cache misses
