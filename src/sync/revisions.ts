import type { Source } from "./plan.ts";
import type { State } from "./state.ts";

/**
 * How one installed skill stands against its source, as the last sync saved it:
 * - `current`: the copy is at the last revision the source gave;
 * - `review`: the source has a newer revision that waits for approval;
 * - `retained`: the source has a newer revision the copy's local edits kept out, until `merge`;
 * - `conflict`: a `merge` left conflict markers that are not resolved yet.
 */
export type SkillRevisionStatus = "current" | "review" | "retained" | "conflict";

export interface SkillRevision {
  name: string;
  source: { id: string; kind: Source["kind"] };
  status: SkillRevisionStatus;
  /** The revision last applied to the copy; null when the source gives none for this skill. */
  installed: string | null;
  /** The newest revision known upstream; null when the source gives none for this skill. */
  upstream: string | null;
  /** When the held update was first seen. */
  pendingSince?: string;
  /** Files, relative to the skill, that merge left conflicts in. */
  conflicts?: string[];
}

/**
 * The installed skills with their revisions, from a loaded state alone: it reads and writes
 * nothing, so a dry run's preview, which never saves state, is never shown as installed. A git
 * source's revision is the commit; an npm source's the package version, known for a skill only
 * while no update is held, since the source's version moves on past a held copy. Other sources
 * give none. A skill with local edits and no newer upstream is `current`: state alone cannot see it.
 */
export function skillRevisions(state: State): SkillRevision[] {
  const out: SkillRevision[] = [];
  for (const name of Object.keys(state.skills).sort()) {
    const record = state.skills[name];
    if (!record) continue;
    const source = state.sources[record.source];
    if (!source) continue;
    const pending = Object.hasOwn(source.pending, name) ? source.pending[name] : undefined;
    const copy = Object.hasOwn(source.skills, name) ? source.skills[name] : undefined;
    const conflict =
      state.conflicts && Object.hasOwn(state.conflicts, name) ? state.conflicts[name] : undefined;
    const installed =
      source.kind === "git"
        ? (copy?.commit ?? null)
        : source.kind === "npm" && copy && !pending
          ? (source.version ?? null)
          : null;
    const upstream = pending
      ? source.kind === "npm"
        ? (source.version ?? null)
        : (pending.commit ?? null)
      : installed;
    out.push({
      name,
      source: { id: record.source, kind: source.kind },
      status: conflict
        ? "conflict"
        : pending
          ? pending.reason === "review"
            ? "review"
            : "retained"
          : "current",
      installed,
      upstream,
      ...(pending ? { pendingSince: pending.since } : {}),
      ...(conflict ? { conflicts: [...conflict.files] } : {}),
    });
  }
  return out;
}
