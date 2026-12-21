import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";
import { resolveSource } from "skills";
import type { Places } from "fleethosts/places";
import {
  createLinkTargetCache,
  type DesiredLink,
  errorText,
  type Hashes,
  hashDir,
  isErrno,
  type LinkTargetCache,
  linkTarget,
  linkTargetDir,
  lstat,
  recordFile,
  nameKey,
  readTargetManifest,
  recoverRenames,
  resolvedHashes,
  samePath,
  sameTree,
  type TargetReport,
  writeJson,
  tildify,
} from "../../io/index.ts";
import { isVendoredKind } from "../plan.ts";
import { SKIP_LINKED_SKILL_MD, type Run, previewOf, sourceWon } from "./run.ts";

class PartialPruneError extends Error {
  constructor(aside: string, cause: unknown) {
    super(
      `incomplete cleanup: what is left is in ${tildify(aside)}, and the next sync finishes removing it (${errorText(cause)})`,
    );
  }
}

/**
 * Deletes the copy at `path` while it still hashes to `hashes`, and says whether it did. The copy
 * is renamed aside whole first, so a folder that refuses leaves it as it was, and a copy that
 * cannot be deleted goes back under its name, where its record still finds it. `staging` gets the
 * name of the folder the copy moves into before it moves, so a run that is stopped halfway leaves
 * a record of where the copy went.
 */
function removeFormerCopy(
  places: Places,
  path: string,
  hashes: Hashes,
  staging: (folder: string) => void,
): boolean {
  // A new folder of its own beside the copy: its name is short, whatever the copy's is, and
  // nothing else can be in it.
  const work = mkdtempSync(join(dirname(path), ".pruning-"));
  const aside = join(work, "copy");
  let intactEntries: string[] | undefined;
  try {
    staging(basename(work));
    renameSync(path, aside);
    const entries = new Map();
    const same = sameTree(hashDir(places, aside, entries), hashes);
    if (same) {
      intactEntries = [...entries.keys()];
      rmSync(aside, { recursive: true, force: true });
    } else renameSync(aside, path);
    return same;
  } catch (error) {
    if (lstat(aside)) {
      try {
        const entries = new Map();
        const intact =
          intactEntries === undefined ||
          (sameTree(hashDir(places, aside, entries), hashes) &&
            entries.size === intactEntries.length &&
            intactEntries.every((entry) => entries.has(entry)));
        if (!intact || lstat(path)) throw error;
        renameSync(aside, path);
      } catch {
        throw new PartialPruneError(aside, error);
      }
    }
    throw error;
  } finally {
    // A copy that could not go back stays in it.
    removeEmptyDir(work);
  }
}

/** Removes `dir` only while it is empty, so whatever a failed cleanup left in it stays. */
function removeEmptyDir(dir: string) {
  try {
    rmdirSync(dir);
  } catch {
    // Not empty (or already gone): there is nothing to clean up.
  }
}

/** Throws what a removal in `dir` would: a dry run removes nothing, so it asks the folder instead. */
const wouldWrite = (dir: string) => accessSync(dir, constants.W_OK | constants.X_OK);

/** Throws what removing the folder `tree` would: each folder in it has to let its entries go. */
function wouldRemove(tree: string, willRename = false) {
  wouldWrite(dirname(tree));
  const walk = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (entries.length > 0 || (willRename && dir === tree)) wouldWrite(dir);
    for (const entry of entries) if (entry.isDirectory()) walk(join(dir, entry.name));
  };
  walk(tree);
}

/**
 * Removes the links the program made in a folder it no longer links into, except the ones `keep`
 * names, and leaves whatever changed since it made them.
 */
async function pruneFormerTarget(
  places: Places,
  dir: string,
  keep: (name: string) => Promise<boolean>,
  dryRun: boolean,
): Promise<TargetReport> {
  const report: TargetReport = {
    dir,
    former: true,
    created: [],
    replaced: [],
    removed: [],
    foreign: [],
    warnings: [],
    errors: [],
  };
  const file = join(dir, recordFile(places));
  try {
    const manifest = readTargetManifest(places, dir, report.warnings);
    if (!dryRun) recoverRenames(dir, new Set(Object.keys(manifest.links)));
    const changed = (path: string) =>
      `${tildify(path)} changed since ${places.program} made it, so it is not removed`;
    let forgot = false;
    for (const [name, record] of Object.entries(manifest.links)) {
      const path = join(dir, name);
      const staged = { now: false };
      try {
        const kept = await keep(name);
        if (kept && !record.pruneAside) continue;
        // A removal an earlier run started: the record names the folder the copy moved into.
        if (record.pruneAside) {
          const work = join(dir, record.pruneAside);
          const aside = join(work, "copy");
          if (lstat(aside)) {
            const left = hashDir(places, aside);
            const hashes = record.hashes ?? {};
            const onlyRecorded = Object.entries(left).every(([f, hash]) => hashes[f] === hash);
            const whole = Object.keys(hashes).every((f) => f in left);
            if (kept && (!whole || lstat(path))) {
              // The copy is what the agent falls back on, and it cannot go back as it was.
              report.errors.push(
                `${tildify(aside)}: incomplete cleanup, and ${name} is still needed in ${tildify(dir)}; ${whole ? `move it back to ${tildify(path)}` : "check the remaining files"}`,
              );
              continue;
            }
            if (!kept && onlyRecorded) {
              // Only files the program made are left, so the removal is finished. Whatever has
              // the name by now was put there since, and stays.
              // A dry run counts the record write too, so it fails where the run would.
              if (dryRun) wouldRemove(aside);
              else {
                rmSync(aside, { recursive: true, force: true });
                removeEmptyDir(work);
                delete manifest.links[name];
              }
              forgot = true;
              report.removed.push(name);
              continue;
            }
            if (lstat(path)) {
              report.errors.push(
                `${tildify(aside)}: incomplete cleanup, and ${tildify(path)} is in the way of putting it back; check and remove the remaining files`,
              );
              continue;
            } else if (dryRun) {
              if (!kept) report.warnings.push(changed(aside));
              continue;
            } else renameSync(aside, path);
          }
          if (!dryRun) {
            removeEmptyDir(work);
            delete record.pruneAside;
          }
          forgot = true;
        }
        if (kept) continue;
        const current = lstat(path);
        if (current?.isSymbolicLink() && samePath(linkTarget(path), record.target)) {
          if (dryRun) wouldWrite(dir);
          else {
            try {
              unlinkSync(path);
            } catch (error) {
              if (!isErrno(error, "EPERM", "EISDIR")) throw error;
              rmdirSync(path);
            }
          }
          report.removed.push(name);
        } else if (
          current?.isDirectory() &&
          record.kind === "copy" &&
          record.hashes &&
          sameTree(hashDir(places, path), record.hashes)
        ) {
          // Renamed aside whole before anything in it goes: a folder that refuses keeps the copy.
          // The record says where it goes first, so a run stopped halfway is finished by the next.
          const staging = (folder: string) => {
            const links = { ...manifest.links, [name]: { ...record, pruneAside: folder } };
            writeJson(file, { ...manifest, links });
            record.pruneAside = folder;
            staged.now = true;
          };
          if (dryRun) wouldRemove(path, true);
          else if (!removeFormerCopy(places, path, record.hashes, staging)) {
            report.warnings.push(changed(path));
            delete manifest.links[name];
            forgot = true;
            continue;
          }
          report.removed.push(name);
        } else if (current) {
          report.warnings.push(changed(path));
        }
        delete manifest.links[name];
        forgot = true;
      } catch (error) {
        // The copy is back under its name unless the cleanup is incomplete.
        if (staged.now && !(error instanceof PartialPruneError)) {
          delete record.pruneAside;
          forgot = true;
        }
        report.errors.push(`${tildify(path)}: ${errorText(error)}`);
      }
    }
    if (dryRun) {
      if (forgot) wouldWrite(dir);
    } else {
      if (Object.keys(manifest.links).length === 0) rmSync(file, { force: true });
      else if (forgot) writeJson(file, manifest);
    }
  } catch (error) {
    report.errors.push(`${tildify(file)}: ${errorText(error)}`);
  }
  return report;
}

/** Follow each component: realpath alone hides former entries reached via intermediate links. */
function independentSkill(path: string, former: ReadonlySet<string>): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    const windows = process.platform === "win32";
    const separator = windows ? /[\\/]/ : "/";
    let parent = parse(path).root;
    let parts = path.slice(parent.length).split(separator);
    let links = 0;
    for (let part = parts.shift(); part !== undefined; part = parts.shift()) {
      if (!part || part === ".") continue;
      if (part === "..") {
        parent = dirname(parent);
        continue;
      }
      const entry = join(parent, part);
      if (former.has(windows ? parent.toLowerCase() : parent)) return false;
      if (!lstat(entry)?.isSymbolicLink()) {
        parent = realpathSync.native(entry);
        continue;
      }
      if (++links > 40) return false;
      const link = readlinkSync(entry);
      const dest = windows
        ? link.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "")
        : link;
      const { root } = parse(dest);
      if (root) parent = resolve(parent, root);
      parts = [...dest.slice(root.length).split(separator), ...parts];
    }
    return true;
  } catch {
    // A path that cannot be resolved cannot be read by an agent either.
    return false;
  }
}

/** What a dry run's preview hands its caller to confirm: the links the run would make. */
function inspectPreview(run: Run, desired: DesiredLink[], pendingCopyEdits: boolean) {
  const preview = previewOf(run);
  if (preview?.inspectConfirmed && pendingCopyEdits) {
    preview.inspectConfirmed([], true);
  } else if (preview?.inspectConfirmed) {
    const confirmed = new Set(
      run.results
        .filter(
          ({ status, previewLimitation }) =>
            status !== "error" && status !== "offline" && !previewLimitation,
        )
        .map(({ id }) => id),
    );
    preview.inspectConfirmed(
      desired.filter((link) => confirmed.has(link.source) && !run.retainedRemovals.has(link)),
      false,
    );
  }
}

/** One folder that can't be written must not stop the others. */
function linkInto(
  run: Run,
  dir: string,
  links: DesiredLink[],
  cache: LinkTargetCache,
): TargetReport {
  try {
    return linkTargetDir(run.places, dir, links, {
      copy: run.options.copy,
      dryRun: run.dryRun,
      cache,
    });
  } catch (error) {
    return {
      dir,
      created: [],
      replaced: [],
      removed: [],
      foreign: [],
      warnings: [],
      errors: [`${tildify(dir)}: ${errorText(error)}`],
    };
  }
}

/** Links the winners into each agent folder and prunes the former ones. Returns when it linked. */
export async function linkSkills(run: Run, pendingCopyEdits: boolean): Promise<string> {
  if (run.targets.length === 0)
    run.warnings.push(
      run.loaded.root.agents === "all"
        ? `no agent is installed here, so no skills were linked: "agents": "all" means every agent whose folder is in your home, such as ~/.claude for Claude Code. Install one, or name agents in the manifest (\`${run.places.program} agents\` lists the ids)`
        : "none of the manifest's agents has a global skills folder, so no skills were linked",
    );
  const desired = [...run.winners.values()];
  inspectPreview(run, desired, pendingCopyEdits);
  run.doing = "linking skills into agent folders";
  const cache = createLinkTargetCache(run.copySnapshots);
  run.targetReports = run.targets.map((target) => linkInto(run, target.dir, desired, cache));
  const publishedAt = new Date().toISOString();
  await pruneFormerTargets(run);
  return publishedAt;
}

/** Skills linked in place keep their SKILL.md as it is, and a link there is skipped by these. */
export function warnLinkedSkillMd(run: Run) {
  const strict = Object.entries(SKIP_LINKED_SKILL_MD)
    .filter(([id]) => run.targets.some((target) => target.agents.includes(id)))
    .map(([, name]) => name);
  if (strict.length > 0 && !run.options.copy)
    for (const result of run.results) {
      if (result.kind !== "local" && result.kind !== "clone") continue;
      for (const skill of result.skills)
        if (
          run.winners.get(skill.name)?.source === result.id &&
          lstat(join(skill.dir, "SKILL.md"))?.isSymbolicLink()
        )
          run.warnings.push(
            `${result.id}: ${strict.join(" and ")} won't load ${skill.name}: its SKILL.md is a symlink (${tildify(join(skill.dir, "SKILL.md"))}); make it a regular file, or sync with --copy`,
          );
    }
}

/** A dry run says what it could not model: the sources' own limits and the copies an update may refresh. */
export function notePreviewLimits(run: Run) {
  if (run.dryRun)
    for (const { previewLimitation } of run.results)
      if (previewLimitation) run.previewLimitations.push(previewLimitation);
  if (run.dryRun && run.options.copy) {
    for (const result of run.results) {
      if (!isVendoredKind(result.kind)) continue;
      for (const skill of result.updated) {
        const copyMayBeRefreshed = run.targetReports.some(
          (target) =>
            !target.former &&
            !target.skipped &&
            !target.created.includes(skill) &&
            !target.replaced.includes(skill) &&
            !target.foreign.includes(skill),
        );
        if (copyMayBeRefreshed && sourceWon(run, result, skill))
          run.previewLimitations.push(
            `the incoming update to ${skill} (${result.id}) may refresh skill copies not listed under replacements`,
          );
      }
    }
  }
}

/** Follows links, so two spellings of one folder compare equal. */
function realDir(dir: string) {
  let path = dir;
  try {
    if (existsSync(dir)) path = realpathSync.native(dir);
  } catch {
    // Windows opens the folder to resolve it, which an ACL that denies writing refuses; the
    // folder is still reported by the link step.
  }
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function directoryIdentity(dir: string) {
  try {
    const stat = statSync(dir, { bigint: true, throwIfNoEntry: false });
    if (stat?.isDirectory() && stat.ino !== 0n) return `${stat.dev}:${stat.ino}`;
  } catch {
    return undefined;
  }
}

/** What `usableCopy` knows about the folders of this run, by real path. */
interface FolderIndex {
  former: ReadonlySet<string>;
  reportsByDir: ReadonlyMap<string, TargetReport>;
  agentsByDir: ReadonlyMap<string, ReadonlySet<string>>;
}

async function usableCopy(run: Run, folders: FolderIndex, dir: string, wanted: DesiredLink) {
  try {
    const key = realDir(dir);
    const report = folders.reportsByDir.get(key);
    const readers = folders.agentsByDir.get(key);
    if (
      !report ||
      !readers ||
      report.skipped ||
      report.errors.length ||
      report.foreign.includes(wanted.name)
    )
      return false;
    const planned =
      run.dryRun && (report.created.includes(wanted.name) || report.replaced.includes(wanted.name));
    const file = join(planned ? wanted.target : resolve(dir, wanted.name), "SKILL.md");
    const plannedCopy = planned && run.options.copy;
    if (plannedCopy) {
      if (!resolvedHashes(run.places, wanted.target, wanted.root)["SKILL.md"]) return false;
    } else {
      if (!independentSkill(file, folders.former)) return false;
      if (
        [...readers].some((agent) => Object.hasOwn(SKIP_LINKED_SKILL_MD, agent)) &&
        lstat(file)?.isSymbolicLink()
      )
        return false;
    }
    if (!readers.has("gemini-cli")) return true;
    const found = await resolveSource(dirname(file));
    try {
      return found.skills.some((skill) => skill.path === ".");
    } finally {
      await found.dispose();
    }
  } catch {
    return false;
  }
}

/**
 * Links the program made in folders it no longer links into are removed. A folder that is a
 * link, or another path to a current target, is left alone.
 */
async function pruneFormerTargets(run: Run) {
  const current = new Set(run.targets.map((target) => realDir(target.dir)));
  const currentIdentities = new Set(run.targets.map(({ dir }) => directoryIdentity(dir)));
  currentIdentities.delete(undefined);
  // Two spellings of one folder (a link in a parent folder) are one former folder, pruned once
  // with every replacement either spelling has.
  const formerDirs = new Map<string, string>();
  for (const dir of run.host.formerTargets(run.targets)) {
    const key = realDir(dir);
    if (
      lstat(dir)?.isDirectory() &&
      !current.has(key) &&
      !currentIdentities.has(directoryIdentity(dir)) &&
      !formerDirs.has(key) &&
      existsSync(join(dir, recordFile(run.places)))
    )
      formerDirs.set(key, dir);
  }
  const replacements = new Map<string, Set<string>>();
  for (const [dir, next] of run.host.replacementTargets?.(run.targets) ?? []) {
    const known = replacements.get(realDir(dir));
    if (known) for (const target of next) known.add(target);
    else replacements.set(realDir(dir), new Set(next));
  }
  const agentsByDir = new Map<string, Set<string>>();
  for (const { dir, agents } of run.targets) {
    const key = realDir(dir);
    const readers = agentsByDir.get(key) ?? new Set<string>();
    for (const agent of agents) readers.add(agent);
    agentsByDir.set(key, readers);
  }
  const folders: FolderIndex = {
    former: new Set(formerDirs.keys()),
    reportsByDir: new Map(run.targetReports.map((report) => [realDir(report.dir), report])),
    agentsByDir,
  };
  for (const [key, dir] of formerDirs) {
    const next = replacements.get(key);
    // A skill stays in its former folder while a folder that replaces it has no usable copy.
    const keep = async (name: string) => {
      const wanted = run.byKey.get(nameKey(name));
      if (!next || !wanted) return false;
      for (const target of next) if (!(await usableCopy(run, folders, target, wanted))) return true;
      return false;
    };
    run.targetReports.push(await pruneFormerTarget(run.places, dir, keep, run.dryRun));
  }
}
