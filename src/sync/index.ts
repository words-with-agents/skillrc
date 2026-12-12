// The sync engine, skillrc/sync: sources, sync, entries, files, forks, merges and adopts,
// and state. It works on a Plan a program reads from its own config and a SyncHost the program
// gives it, and names no program.
export {
  adoptSkill,
  conflictLines,
  confine,
  diffPending,
  diffSkill,
  forkLines,
  forkSkill,
  mergeSkill,
  personalSkillsDir,
  personalSource,
} from "./edits.ts";
export { diffEntry, isMcpEntryId } from "./entrysync.ts";
export {
  FILE_KINDS,
  ITEM_KINDS,
  isFileKind,
  isVendored,
  isVendoredKind,
  type AgentHooksCell,
  type AgentKinds,
  type AgentTarget,
  type CloneSource,
  type FileKind,
  type FileSpecs,
  type Fork,
  type ForkChange,
  type GitSource,
  type Hook,
  type IndexSource,
  type InPlaceSource,
  type LocalSource,
  type McpCell,
  type NpmSource,
  type Plan,
  type PlanEdit,
  type PlanRoot,
  type Source,
  type SourceCommon,
  type SyncHost,
  type UpdateMode,
  type VendoredSource,
} from "./plan.ts";
export type { HookRun, Report } from "./report.ts";
export { skillRevisions, type SkillRevision, type SkillRevisionStatus } from "./revisions.ts";
export { skillRecord } from "./skill-record.ts";
export { type AgentInfo, detectAgents, getSupportedAgents, listSkills } from "./skills.ts";
export { cloneAt, confirmCloneSkills, select, type SourceResult } from "./sources.ts";
export { loadState, saveState, type State } from "./state.ts";
export { sweepJsonTemps, sync, type SyncOptions, withSyncLock } from "./sync.ts";
export {
  isRemoteGit,
  rewriteUrl,
  teamGitProblem,
  teamUrlProblem,
  type UrlRewrite,
  urlRewrites,
} from "./teamurl.ts";
