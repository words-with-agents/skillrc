import { existsSync, mkdirSync } from "node:fs";
import { git } from "fleethosts/exec";
import type { Places } from "fleethosts/places";
import { listFiles } from "../io/index.ts";
import { SKIP_DIRS } from "./files.ts";
import type { Source } from "./plan.ts";
import type { SourceState } from "./state.ts";
import type { SourceContext, SourceResult } from "./sources/discover.ts";
import { syncClone, syncLocal } from "./sources/clone.ts";
import { syncVendored } from "./sources/fetch.ts";
import { filesAt } from "./sources/apply.ts";
import { inPlaceFiles } from "./sources/items.ts";

export { cloneAt, confirmCloneSkills } from "./sources/clone.ts";
export {
  failedResult,
  type Found,
  select,
  type SkillEntry,
  type SourceResult,
  type SourceStatus,
} from "./sources/discover.ts";
export { pendingGitBase, pendingNpmRevision } from "./sources/fetch.ts";
export { prefetchClones } from "./sources/clones.ts";
export { prefetchGitSources } from "./sources/git.ts";
export { prefetchIndexSources } from "./sources/indexes.ts";
export { prefetchNpmSources } from "./sources/npm.ts";
export { storePaths } from "./sources/store.ts";

/** Every file a hook pattern for this source could match, named as in `changed`. */
export async function sourceFiles(
  places: Places,
  source: Source,
  result: SourceResult,
): Promise<string[]> {
  if (source.kind === "clone") {
    const listed = await git(["ls-files", "-z"], { cwd: source.path, allowFail: true });
    return listed.code === 0 ? listed.stdout.split("\0").filter(Boolean) : [];
  }
  const skip = source.kind === "local" ? SKIP_DIRS : undefined;
  return [
    ...result.skills.flatMap((skill) =>
      listFiles(places, skill.dir, skip).map((file) => `${filesAt(source, skill)}${file}`),
    ),
    ...result.files.map((entry) => entry.path),
  ];
}

export async function syncSource(
  source: Source,
  state: SourceState,
  ctx: SourceContext,
): Promise<SourceResult> {
  if (!ctx.dryRun) mkdirSync(ctx.storeDir, { recursive: true });
  switch (source.kind) {
    case "clone": {
      const out = await syncClone(source, state, ctx);
      if (existsSync(source.path)) inPlaceFiles(source, state, out, source.path);
      return out;
    }
    case "local": {
      const out = await syncLocal(source, state, ctx);
      if (!out.error) inPlaceFiles(source, state, out, source.local);
      return out;
    }
    case "git":
    case "index":
    case "npm":
      return syncVendored(source, state, ctx);
    default: {
      const exhaustive: never = source;
      return exhaustive;
    }
  }
}
