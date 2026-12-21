// Child processes and `Places` come from fleethosts (`fleethosts/exec`, `fleethosts/places`), so
// one registry owns every child process. `Places` is re-exported because every function here takes one.
export type { Places } from "fleethosts/places";
export {
  editConfigFile,
  type KeyEdit,
  lockFile,
  readConfigFile,
  readText,
  replaceIfUnchanged,
  valueAt,
} from "./configfile.ts";
export {
  decideEntry,
  type EntryDecision,
  type EntryRecord,
  hashValue,
  sameValue,
} from "./entries.ts";
export { errorMessage, errorText, UserError } from "./errors.ts";
export {
  changedFiles,
  changedModes,
  copyDir,
  copyExecuteBits,
  copiedFiles,
  copyResolved,
  countCopies,
  dict,
  dirSnapshot,
  executables,
  fileStamp,
  hashDir,
  type Hashes,
  inside,
  isErrno,
  isMergeScratch,
  isRecord,
  isRunning,
  isStringList,
  jsonErrorAt,
  JsonFileError,
  jsonTempWriter,
  linkOnPath,
  listFiles,
  lstat,
  mergeRecoveryPointer,
  mergeWorkspaceReceipt,
  moveDir,
  readJson,
  readJsonFile,
  readJsonOrNothing,
  readMergeRecoveryPointer,
  recoverRenames,
  recoverReplaced,
  registerMergeWorkspace,
  removeUnchanged,
  renameFolder,
  replaceDir,
  replaceUnchanged,
  resolvedHashes,
  samePath,
  sameTree,
  sha256,
  SKILL_LIMITS,
  skillBudget,
  SkillTooLargeError,
  tempOwner,
  type TreeSnapshot,
  withoutBom,
  writeJson,
} from "./fs.ts";
export {
  type CachedClone,
  cloneKey,
  collisions,
  fetchClone,
  gitUrl,
  hasCachedClone,
  isCommitRef,
  NO_GIT_REDIRECTS,
  type Refusal,
  refusals,
  repoKey,
  splitRepoPath,
  withGitTree,
} from "./gitcache.ts";
export {
  globBase,
  globFilter,
  GlobWorkLimitError,
  MAX_GLOB_LENGTH,
  splitHookPattern,
} from "./glob.ts";
export { expandPath, tildify, xdgDir } from "./home.ts";
export { editJsonText } from "./jsonedit.ts";
export { sameJson } from "./jsontext.ts";
export {
  createLinkTargetCache,
  type DesiredLink,
  type LinkTargetCache,
  linkTarget,
  linkTargetDir,
  makeLink,
  readTargetManifest,
  recordFile,
  removeLink,
  type TargetReport,
} from "./linker.ts";
export {
  create,
  LOCK_MAX_AGE_MS,
  LockHeldError,
  lockText,
  readLock,
  syncRunning,
  takeLock,
} from "./lock.ts";
export {
  assertSegment,
  findName,
  GIT_FOLDER,
  nameKey,
  segmentProblem,
  sourceIdProblem,
} from "./names.ts";
export {
  createCappedFetch,
  type FetchBudget,
  fetchNpm,
  guardedFetch,
  parseNpmSpec,
  registryUrl,
  urlOrigin,
} from "./npm.ts";
export { readTarFiles, tarFileSizes, zipEntries } from "./tar.ts";
export { manageTomlString, read as readToml, readTomlTable, setTomlTable } from "./tomledit.ts";
