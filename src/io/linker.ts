import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  changedModes,
  copyResolved,
  dirSnapshot,
  type DroppedLink,
  type Hashes,
  dict,
  hashDir,
  isErrno,
  isRecord,
  JsonFileError,
  lstat,
  projectLinks,
  readJson,
  recoverRenames,
  renameFolder,
  resolvedSnapshot,
  samePath,
  sameTree,
  type TreeSnapshot,
  writeJson,
} from "./fs.ts";
import { nameKey, segmentProblem } from "./names.ts";
import { errorText } from "./errors.ts";
import { tildify } from "./home.ts";
import type { Places } from "fleethosts/places";

/** The record of the links a program made in a folder: `.<program>-manifest.json`. */
export const recordFile = (places: Pick<Places, "program">) => `.${places.program}-manifest.json`;

export type LinkKind = "symlink" | "junction" | "copy";

export interface LinkRecord {
  target: string;
  kind: LinkKind;
  source: string;
  /** For copies: the files as written, to tell an edited copy from a stale one. */
  hashes?: Hashes;
  /** For copies: the folder links in the skill were followed into (see `DesiredLink`). */
  root?: string;
  /**
   * For copies in `pruning`: the folder in this one that the copy moves into, as `copy`, to be
   * deleted. An empty `removed` takes its place once it is gone, until the record forgets the copy.
   */
  pruneAside?: string;
}

export interface TargetManifest {
  version: 1;
  /** What the program made and may change or remove, by name. */
  links: Record<string, LinkRecord>;
  /** Copies that moved aside: whatever has the name now is not the program's. */
  pruning?: Record<string, LinkRecord>;
  /** Folders copies moved into, to clear once the record no longer names what they held. */
  pruned?: string[];
}

export interface DesiredLink {
  name: string;
  target: string;
  source: string;
  /** The folder a copy follows links in the skill into: a working clone. Without it, anywhere. */
  root?: string;
}

export interface TargetReport {
  dir: string;
  created: string[];
  replaced: string[];
  removed: string[];
  /** Hand-made folders and links the program did not create, left as they are. */
  foreign: string[];
  skipped?: string;
  /** A folder the program linked into before and no longer does: only its old links are removed. */
  former?: boolean;
  warnings: string[];
  /** Links that could not be made, changed or removed, and folders that could not be written. */
  errors: string[];
}

/** The folder directly inside the target that contains `pruneAside`. */
const pruneFolder = (pruneAside: string) => pruneAside.split("/")[0]!;

/** Whether what is left of a copy moved aside is only what the program made, and all of it. */
export function leftOfCopy(places: Places, aside: string, { hashes = {} }: LinkRecord) {
  const left = hashDir(places, aside);
  return {
    onlyRecorded: Object.entries(left).every(([file, hash]) => hashes[file] === hash),
    whole: Object.keys(hashes).every((file) => file in left),
  };
}

/** Throws what a removal in `dir` would: a dry run removes nothing, so it asks the folder instead. */
export const wouldWrite = (dir: string) => accessSync(dir, constants.W_OK | constants.X_OK);

/** Throws what removing the folder `tree` would: each folder in it has to let its entries go. */
export function wouldRemove(tree: string, willRename = false) {
  wouldWrite(dirname(tree));
  const walk = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (entries.length > 0 || (willRename && dir === tree)) wouldWrite(dir);
    for (const entry of entries) if (entry.isDirectory()) walk(join(dir, entry.name));
  };
  walk(tree);
}

/** Deletes the copy moved aside into `work`, and leaves an empty `removed` there to say so. */
export function removeMovedCopy(work: string) {
  const aside = join(work, "copy");
  for (const name of readdirSync(aside))
    rmSync(join(aside, name), { recursive: true, force: true });
  renameSync(aside, join(work, "removed"));
}

/** Removes `dir` only while it is empty, so whatever a failed cleanup left in it stays. */
export function removeEmptyDir(dir: string) {
  try {
    rmdirSync(dir);
  } catch {
    // Not empty (or already gone): there is nothing to clean up.
  }
}

/** Forgets a copy whose removal ended; its folder is cleared after the record is written. */
export function forgetMoved(manifest: TargetManifest, name: string, pruneAside: string) {
  delete manifest.pruning?.[name];
  manifest.pruned = [...new Set([...(manifest.pruned ?? []), pruneFolder(pruneAside)])];
}

/** Writes the record, then clears the folders of the copies it no longer names. */
export function writeTargetManifest(places: Places, dir: string, manifest: TargetManifest) {
  const file = join(dir, recordFile(places));
  writeJson(file, manifest);
  if (!manifest.pruned) return;
  const used = new Set(
    Object.values(manifest.pruning ?? {}).map(({ pruneAside = "" }) => pruneFolder(pruneAside)),
  );
  for (const name of manifest.pruned) {
    const folder = join(dir, name);
    for (const child of lstat(folder)?.isDirectory() ? readdirSync(folder) : []) {
      if (!lstat(join(folder, child))?.isDirectory()) continue;
      removeEmptyDir(join(folder, child, "removed"));
      removeEmptyDir(join(folder, child));
    }
    if (!used.has(name)) removeEmptyDir(folder);
  }
}

/** Writes the record and stops naming the folders it cleared. */
export function settleTargetManifest(places: Places, dir: string, manifest: TargetManifest) {
  writeTargetManifest(places, dir, manifest);
  if (!manifest.pruned) return;
  delete manifest.pruned;
  if (Object.keys(manifest.pruning ?? {}).length === 0) delete manifest.pruning;
  writeJson(join(dir, recordFile(places)), manifest);
}

/** Sorts the copies a removal named by where a stopped run left each one. */
function resolvePruning(
  dir: string,
  manifest: TargetManifest,
  named: Record<string, LinkRecord>,
  warnings: string[],
) {
  for (const [name, record] of Object.entries(named)) {
    const { pruneAside, ...owned } = record;
    if (pruneAside === undefined) continue;
    const work = join(dir, pruneAside);
    // A folder replaced by a link after a stopped run no longer belongs to this cleanup.
    const folder = lstat(join(dir, pruneFolder(pruneAside)));
    if (
      (folder && !folder.isDirectory()) ||
      [work, join(work, "copy")].some((path) => {
        const entry = lstat(path);
        return entry && !entry.isDirectory();
      })
    ) {
      warnings.push(`${tildify(work)}: cleanup folder was replaced, so it was left alone`);
      continue;
    }
    if (lstat(join(work, "copy"))) {
      (manifest.pruning ??= dict())[name] = record;
      continue;
    }
    forgetMoved(manifest, name, pruneAside);
    // Without the folder nothing says the copy never moved, so what has the name is left alone.
    const moved = lstat(join(work, "removed")) || !folder;
    if (!moved && !Object.hasOwn(manifest.links, name)) manifest.links[name] = owned;
  }
}

/**
 * The links the program made in `dir`. A record that does not parse reads as empty, with a
 * warning: links it can't prove it made are then never pruned, only re-recorded when they point
 * where the program would link anyway.
 */
export function readTargetManifest(
  places: Places,
  dir: string,
  warnings: string[] = [],
): TargetManifest {
  let raw: unknown;
  const own = join(dir, recordFile(places));
  try {
    raw = readJson(own);
  } catch (error) {
    if (!(error instanceof JsonFileError)) throw error;
    warnings.push(
      `${tildify(own)} is not valid JSON, so ${places.program} started a new one; links it no longer knows it made stay where they are`,
    );
    return { version: 1, links: dict() };
  }
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.links))
    return { version: 1, links: dict() };
  const manifest: TargetManifest = { version: 1, links: readLinks(raw.links) };
  if (Array.isArray(raw.pruned)) {
    const pruned = raw.pruned.filter((name) => typeof name === "string" && PRUNE_FOLDER.test(name));
    if (pruned.length > 0) manifest.pruned = pruned;
  }
  if (isRecord(raw.pruning)) resolvePruning(dir, manifest, readLinks(raw.pruning, true), warnings);
  return manifest;
}

const PRUNE_FOLDER = /^\.pruning-[a-zA-Z0-9]+$/;

function readLinks(raw: Record<string, unknown>, pruning = false): Record<string, LinkRecord> {
  const links = dict<LinkRecord>();
  for (const [name, record] of Object.entries(raw)) {
    if (!isRecord(record) || typeof record.target !== "string" || typeof record.source !== "string")
      continue;
    // A record is only trusted to name a folder directly inside this one.
    if (segmentProblem(name) || pruning !== Object.hasOwn(record, "pruneAside")) continue;
    const kind = record.kind === "junction" || record.kind === "copy" ? record.kind : "symlink";
    links[name] = {
      target: record.target,
      kind,
      source: record.source,
      ...(typeof record.pruneAside === "string" &&
      PRUNE_FOLDER.test(pruneFolder(record.pruneAside)) &&
      record.pruneAside === `${pruneFolder(record.pruneAside)}/${name}`
        ? { pruneAside: record.pruneAside }
        : {}),
      ...(typeof record.root === "string" ? { root: record.root } : {}),
      ...(isRecord(record.hashes)
        ? {
            hashes: dict(Object.entries(record.hashes).map(([k, v]) => [k, String(v)])),
          }
        : {}),
    };
  }
  return links;
}

const stripLongPrefix = (path: string) => path.replace(/^\\\\\?\\/, "");

/** Where a link points, as an absolute path. */
export function linkTarget(path: string): string {
  return resolve(dirname(path), stripLongPrefix(readlinkSync(path)));
}

export function matchesLink(record: LinkRecord, target: string): boolean {
  return record.kind !== "copy" && samePath(target, record.target);
}

/** Removes a link without touching what it points to. */
export function removeLink(path: string) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!isErrno(error, "EPERM", "EISDIR")) throw error;
    rmdirSync(path);
  }
}

/**
 * Links `path` to the `link.target` folder: a symlink, a junction on Windows, or a copy that holds
 * no links (see `copyResolved`), since Codex and Cursor skip a skill whose SKILL.md is a link.
 */
export function makeLink(
  places: Places,
  link: Pick<DesiredLink, "target" | "root">,
  path: string,
  copy: boolean,
): { kind: LinkKind; dropped: DroppedLink[] } {
  mkdirSync(dirname(path), { recursive: true });
  if (!copy) {
    try {
      symlinkSync(link.target, path, process.platform === "win32" ? "junction" : "dir");
      return { kind: process.platform === "win32" ? "junction" : "symlink", dropped: [] };
    } catch (error) {
      if (process.platform !== "win32") throw error;
    }
  }
  // Made beside `path` and renamed into place whole: a copy cut short would read as the user
  // deleting the files it missed, and the next sync would delete them from the skill.
  const staging = mkdtempSync(join(dirname(path), `.${places.program}-copy-`));
  try {
    const temp = join(staging, "skill");
    const dropped = copyResolved(places, link.target, temp, link.root);
    renameSync(temp, path);
    return { kind: "copy", dropped };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

const DROPPED = {
  outside: "to a place outside the source",
  nothing: "to nothing",
  loop: "to a folder that holds it",
  again: "to a folder the copy holds already",
} as const;

/** Per-sync cache of resolved source trees and unchanged target copies shared across target dirs. */
export interface LinkTargetCache {
  sources: Map<string, TreeSnapshot>;
  copies?: Map<string, TreeSnapshot>;
}

/** Creates a fresh per-sync snapshot cache for `linkTargetDir`. */
export function createLinkTargetCache(copies?: Map<string, TreeSnapshot>): LinkTargetCache {
  return { sources: new Map(), ...(copies ? { copies } : {}) };
}

/** What linking one folder reads and records as it goes. */
interface Linking {
  destination: ReturnType<typeof projectLinks>;
  places: Places;
  dir: string;
  copy: boolean;
  dryRun: boolean;
  report: TargetReport;
  manifest: TargetManifest;
  /** The skills to link, by name, without those whose name no folder can have. */
  wanted: Map<string, DesiredLink>;
  cache?: LinkTargetCache;
  /** The names in `dir`, read by the first warning that needs them (see `listedName`). */
  listed?: Set<string>;
}

const failed = ({ report, dir }: Linking, name: string, error: unknown) =>
  report.errors.push(`${tildify(join(dir, name))}: ${errorText(error)}`);

/**
 * Makes sure `dir` can hold links, creating it unless this is a dry run. Otherwise says why not in
 * `report` and returns undefined; else whether the folder existed.
 */
function openDir(
  places: Places,
  dir: string,
  dryRun: boolean,
  report: TargetReport,
): { existed: boolean } | undefined {
  const stat = lstat(dir);
  if (stat?.isSymbolicLink()) {
    report.skipped = `${tildify(dir)} is a link to ${tildify(linkTarget(dir))}; run \`${places.program} init\` to give it one link per skill`;
    return undefined;
  }
  if (stat && !stat.isDirectory()) {
    report.skipped = `${tildify(dir)} is not a folder`;
    return undefined;
  }
  try {
    if (!stat && !dryRun) mkdirSync(dir, { recursive: true });
    if (stat) accessSync(dir, constants.W_OK);
  } catch (error) {
    report.errors.push(`${tildify(dir)}: ${errorText(error)}; its skills were not linked`);
    return undefined;
  }
  return { existed: stat !== undefined };
}

/** Makes `name` hold the link, replacing what the program made there before when `replacing`. */
function writeLink(linking: Linking, name: string, link: DesiredLink, replacing: boolean) {
  const { places, dir, copy, dryRun, report, manifest } = linking;
  const path = join(dir, name);
  if (!dryRun) {
    if (replacing) {
      // On a disk that ignores case, `Mine` can replace `mine` and change what the folder lists.
      if (!linking.listed?.has(name)) linking.listed = undefined;
      if (lstat(path)?.isSymbolicLink()) removeLink(path);
      else rmSync(path, { recursive: true, force: true });
    }
    const target = copy ? link.target : linking.destination(dir, link.target);
    const { kind, dropped } = makeLink(places, { ...link, target }, path, copy);
    for (const left of dropped)
      report.warnings.push(
        // doctor-disable-next-line typescript/boundaries/no-inherited-key-lookup -- left.reason is a closed union the DROPPED table covers
        `${tildify(join(link.target, left.path))} links ${DROPPED[left.reason]}, so the copy in ${tildify(path)} leaves it out`,
      );
    manifest.links[name] = {
      target: link.target,
      kind,
      source: link.source,
      ...(kind === "copy"
        ? { hashes: hashDir(places, path), ...(link.root ? { root: link.root } : {}) }
        : {}),
    };
  }
  (replacing ? report.replaced : report.created).push(name);
}

/** A skill renamed only in case or Unicode form (alpha to Alpha) keeps its entry, renamed. */
function renameRecorded(linking: Linking) {
  const { dir, dryRun, manifest, wanted } = linking;
  const previewPaths = new Map<string, string>();
  let candidates: Map<string, string[]> | undefined;
  for (const link of wanted.values()) {
    if (manifest.links[link.name]) continue;
    candidates ??= Map.groupBy(
      Object.keys(manifest.links).filter((name) => !wanted.has(name)),
      nameKey,
    );
    const matches = candidates.get(nameKey(link.name));
    if (!matches?.length) continue;
    const oldName = matches[0]!;
    const record = manifest.links[oldName]!;
    const from = join(dir, oldName);
    const to = join(dir, link.name);
    try {
      // A stale record must not give us ownership of a different link at the new spelling.
      const current = lstat(from);
      if (!current) continue;
      if (
        record.kind === "copy"
          ? !current.isDirectory()
          : !current.isSymbolicLink() || !samePath(linkTarget(from), record.target)
      )
        continue;
      if (dryRun) {
        const destination = lstat(to);
        if (destination && (destination.dev !== current.dev || destination.ino !== current.ino))
          continue;
        // A hard link shares the inode but stays in the folder when renameFolder moves the old name.
        if (destination && current.isSymbolicLink() && current.nlink > 1) {
          const entries = readdirSync(dir);
          if (entries.includes(oldName) && entries.includes(link.name)) continue;
        }
        previewPaths.set(link.name, from);
      } else if (!renameFolder(from, to)) continue;
      manifest.links[link.name] = record;
      delete manifest.links[oldName];
      matches.shift();
    } catch (error) {
      failed(linking, oldName, error);
    }
  }
  return previewPaths;
}

/** Brings `link.name` in line with the link, leaving what the program did not make. */
function linkOne(linking: Linking, link: DesiredLink, previewPath: string | undefined) {
  const { places, dir, copy, dryRun, report, manifest } = linking;
  const path = previewPath ?? join(dir, link.name);
  const current = lstat(path);
  const record = manifest.links[link.name];
  if (!current) {
    writeLink(linking, link.name, link, false);
    return;
  }
  if (current.isSymbolicLink()) {
    const pointsTo = linkTarget(path);
    if (samePath(pointsTo, link.target) && !copy) {
      if (!dryRun)
        manifest.links[link.name] = {
          target: link.target,
          kind: process.platform === "win32" ? "junction" : "symlink",
          source: link.source,
        };
      return;
    }
    if (record && matchesLink(record, pointsTo)) writeLink(linking, link.name, link, true);
    else {
      if (!dryRun) delete manifest.links[link.name];
      const listed = listedName(linking, link.name);
      report.foreign.push(link.name);
      report.warnings.push(
        `${tildify(join(dir, listed))} links to ${tildify(pointsTo)}. ${places.program} cannot confirm it made this link, so it stays${sameFolderNote(listed, link.name)}. To install ${tildify(link.target)} here, delete the link and sync again.`,
      );
    }
    return;
  }
  if (current.isDirectory() && record?.kind === "copy") {
    const cachedCopy = previewPath === undefined ? linking.cache?.copies?.get(path) : undefined;
    const nowSnap = cachedCopy ?? dirSnapshot(places, path);
    const hasLocalEdits = (hashes: Hashes) => {
      if (!record.hashes || sameTree(hashes, record.hashes)) return false;
      report.warnings.push(
        `${tildify(path)} is a copy with local edits, and ${link.name} changed too since it was copied, so it is not refreshed and other agents show ${link.name} without these edits; copy them into ${tildify(link.target)} and delete this copy to make the agents agree`,
      );
      return true;
    };
    if (hasLocalEdits(nowSnap.hashes)) return;
    const sourceKey = `${link.target}\0${link.root ?? ""}`;
    let freshSnap = linking.cache?.sources.get(sourceKey);
    if (!freshSnap) {
      freshSnap = resolvedSnapshot(places, link.target, link.root);
      linking.cache?.sources.set(sourceKey, freshSnap);
    }
    if (
      !copy ||
      !sameTree(nowSnap.hashes, freshSnap.hashes) ||
      !samePath(record.target, link.target) ||
      record.root !== link.root ||
      changedModes(nowSnap.executables, freshSnap.executables).length > 0
    ) {
      // A user may have saved edits while the sync fetched sources.
      if (cachedCopy && hasLocalEdits(hashDir(places, path))) return;
      writeLink(linking, link.name, link, true);
    }
    return;
  }
  const listed = listedName(linking, link.name);
  report.foreign.push(link.name);
  report.warnings.push(
    `${tildify(join(dir, listed))} is a ${current.isDirectory() ? "folder" : "file"} ${places.program} did not make, so it stays${sameFolderNote(listed, link.name)}`,
  );
}

/** Removes the links the program made for skills that are no longer wanted. */
function pruneUnwanted(linking: Linking) {
  const { places, dir, dryRun, report, manifest, wanted } = linking;
  for (const [name, record] of Object.entries(manifest.links)) {
    if (wanted.has(name)) continue;
    const path = join(dir, name);
    try {
      const current = lstat(path);
      if (current?.isSymbolicLink() && matchesLink(record, linkTarget(path))) {
        if (!dryRun) removeLink(path);
        report.removed.push(name);
      } else if (
        current?.isDirectory() &&
        record.kind === "copy" &&
        record.hashes &&
        sameTree(hashDir(places, path), record.hashes)
      ) {
        if (!dryRun) rmSync(path, { recursive: true, force: true });
        report.removed.push(name);
      } else if (current) {
        report.warnings.push(
          `${tildify(path)} changed since ${places.program} made it, so it is not removed`,
        );
      }
      if (!dryRun) delete manifest.links[name];
    } catch (error) {
      // Still recorded, so the next run tries again.
      failed(linking, name, error);
    }
  }
}

/**
 * Deletes what a stopped removal left of its copies, now that the folder is linked into again. One
 * that holds anything the program did not make stays, and so does one whose skill is missing.
 */
function finishPruning({ places, dir, dryRun, report, manifest, wanted }: Linking) {
  if (!manifest.pruning) return;
  const created = dryRun ? new Set(report.created) : undefined;
  for (const [name, record] of Object.entries(manifest.pruning)) {
    const work = join(dir, record.pruneAside!);
    const aside = join(work, "copy");
    try {
      if (!leftOfCopy(places, aside, record).onlyRecorded)
        report.warnings.push(
          `${tildify(aside)}: incomplete cleanup, and it holds files ${places.program} did not make; check and remove the remaining files`,
        );
      else if (!wanted.has(name) || created?.has(name) || lstat(join(dir, name))) {
        if (dryRun) {
          wouldRemove(aside);
          continue;
        }
        removeMovedCopy(work);
        forgetMoved(manifest, name, record.pruneAside!);
      }
    } catch (error) {
      report.warnings.push(`${tildify(aside)}: ${errorText(error)}`);
    }
  }
}

/**
 * Makes each folder hold exactly one link per desired skill. Only links recorded in the folder's
 * manifest are replaced or pruned; hand-made folders and foreign links stay, with a warning.
 */
export function linkTargetDir(
  places: Places,
  dir: string,
  desired: readonly DesiredLink[],
  {
    copy = false,
    dryRun = false,
    cache,
    project,
  }: { copy?: boolean; dryRun?: boolean; cache?: LinkTargetCache; project?: string } = {},
): TargetReport {
  const report: TargetReport = {
    dir,
    created: [],
    replaced: [],
    removed: [],
    foreign: [],
    warnings: [],
    errors: [],
  };
  const opened = openDir(places, dir, dryRun, report);
  if (!opened) return report;
  const manifest = readTargetManifest(places, dir, report.warnings);
  try {
    if (opened.existed && !dryRun) recoverRenames(dir, new Set(Object.keys(manifest.links)));
  } catch (error) {
    report.warnings.push(`${tildify(dir)}: ${errorText(error)}`);
  }
  const wanted = new Map<string, DesiredLink>();
  for (const link of desired) {
    const problem = segmentProblem(link.name);
    if (problem) report.warnings.push(`skipped the skill "${link.name}": its name ${problem}`);
    else wanted.set(link.name, link);
  }
  const linking: Linking = {
    destination: projectLinks(project),
    places,
    dir,
    copy,
    dryRun,
    report,
    manifest,
    wanted,
    cache,
  };
  const previewPaths = renameRecorded(linking);
  for (const link of wanted.values()) {
    try {
      linkOne(linking, link, previewPaths.get(link.name));
    } catch (error) {
      failed(linking, link.name, error);
    }
  }
  pruneUnwanted(linking);
  finishPruning(linking);
  try {
    if (!dryRun && existsSync(dir)) settleTargetManifest(places, dir, manifest);
  } catch (error) {
    failed(linking, recordFile(places), error);
  }
  return report;
}

/**
 * `name` as the folder lists it. On a disk that ignores case or Unicode normalization (macOS,
 * Windows), the skill `Mine` finds the folder `mine`, and a message should name the folder. Reads
 * the folder again only for a name the last read did not list, so a folder of clashing skills is
 * not read once per skill.
 */
function listedName(linking: Linking, name: string): string {
  if (linking.listed?.has(name)) return name;
  try {
    linking.listed = new Set(readdirSync(linking.dir));
  } catch {
    // The folder can be searched but not listed: the message uses the skill's own name.
    return name;
  }
  if (linking.listed.has(name)) return name;
  const key = nameKey(name);
  return linking.listed.values().find((entry) => nameKey(entry) === key) ?? name;
}

/** Why a skill meets a folder with another name, when it does. */
function sameFolderNote(listed: string, name: string): string {
  return listed === name
    ? ""
    : `; this disk keeps "${listed}" and the skill "${name}" in one folder, so ${name} is not linked there`;
}
