---
title: Installation
description: Install skillrc with fleethosts, name your program, and make a first edit to an agent's config.
navigation.order: 2
icon: i-lucide-download
---

```sh pm
pnpm add skillrc fleethosts
```

Requires Node 22.20 or later. Git sources also need `git` on `PATH`.

`fleethosts` gives you `Places`, the object every skillrc function takes first. skillrc depends on it too, so the two share one registry of child processes.

## First run

::steps
### Name your program

```ts
import { standardPlaces } from "fleethosts/places";

const places = standardPlaces("mytool");
```

### Edit an agent's config

```ts
import { editConfigFile } from "skillrc/io";

const result = editConfigFile(
  places,
  "/home/me/.claude/settings.json",
  () => [{ path: ["env", "MYTOOL_HOME"], value: "/home/me/.config/mytool" }],
  { create: true },
);
```

### Read the result

`result.changed` says whether the file changed. `result.skipped` says why it was left for later, such as a lock another program holds. `result.error` says why it can't be edited at all.
::

Next, read [Config files](/guide/config-files) for edits, or [Sync](/guide/sync) to run the whole engine.
