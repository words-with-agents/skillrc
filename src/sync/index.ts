// The sync engine, skillrc/sync: sources, sync, entries, files, forks, merges and adopts,
// and state. It works on a Plan a program reads from its own config and a SyncHost the program
// gives it, and names no program.
export {
  adoptSkill,
  conflictLines,
  confine,
  diffPending,
  diffSkill,
  type Forked,
  forkLines,
  forkSkill,
  type MergeResult,
  mergeSkill,
  personalSkillsDir,
  personalSource,
} from "./edits.ts";
export { diffEntry, isMcpEntryId } from "./entrysync.ts";
export type { FileEntry, FileTarget } from "./files.ts";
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
  type ItemKind,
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
export { skillRecord, type SkillRecord } from "./skill-record.ts";
export { type AgentInfo, detectAgents, getSupportedAgents, listSkills } from "./skills.ts";
export {
  cloneAt,
  confirmCloneSkills,
  type Found,
  select,
  type SkillEntry,
  type SourceResult,
  type SourceStatus,
} from "./sources.ts";
export {
  type FileItems,
  type FileLink,
  type ForkState,
  type InstalledCopy,
  loadState,
  type MergeConflict,
  type OwnedEntry,
  type PendingUpdate,
  saveState,
  type SkillChanges,
  type SourceState,
  type State,
} from "./state.ts";
export { sweepJsonTemps, sync, type SyncOptions, withSyncLock } from "./sync.ts";
export {
  isRemoteGit,
  rewriteUrl,
  teamGitProblem,
  teamUrlProblem,
  type UrlRewrite,
  urlRewrites,
} from "./teamurl.ts";
