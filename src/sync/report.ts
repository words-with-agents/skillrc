import type { TargetReport } from "../io/index.ts";
import type { SourceResult } from "./sources.ts";

export interface HookRun {
  name: string;
  matched: string[];
  code: number | null;
  output: string;
}

export interface Report {
  version: 1;
  host: string;
  program: { name: string; version: string };
  manifest: string;
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  offline: boolean;
  ok: boolean;
  /** Changes whose full destination effects the dry run did not model. */
  previewLimitations?: string[];
  sources: Omit<SourceResult, "skills" | "files">[];
  skills: {
    total: number;
    names: string[];
    added: string[];
    removed: string[];
    updated: string[];
  };
  /** Instruction files, subagents and commands linked into agents' folders. */
  files: {
    total: number;
    /** Every file linked, by the path it is at, with the item (`<kind>/<path>`) it is. */
    links: { path: string; item: string; source: string; agent: string }[];
    /** Paths linked this sync. */
    added: string[];
    /** Items whose file changed upstream this sync. */
    updated: string[];
    /** Destinations relinked or recopied, even if the source bytes didn't change. */
    replaced?: string[];
    /** Paths unlinked this sync. */
    removed: string[];
    /** Links already where the program would link, made by hand, which it now keeps. */
    adopted: string[];
    /** Paths the program would link that hold a file it did not make, left as they are. */
    foreign: string[];
  };
  /**
   * MCP servers and hooks merged into agents' configs, by entry id (`mcp/<agent>/<server>`,
   * `agentHooks/<agent>/...`). Missing from a last run saved before the program merged any.
   */
  entries?: {
    total: number;
    added: string[];
    updated: string[];
    removed: string[];
    /** Entries that already held the manifest's value, which the program now owns. */
    adopted: string[];
    /** Entries edited since the program wrote them, left as they are. */
    held: { id: string; file: string }[];
    /** Keys the program would write that hold a value it did not write, left as they are. */
    foreign: { id: string; file: string }[];
    /** Codex hooks written new or changed, which run only once approved in Codex's /hooks. */
    review: string[];
    /** Config files not edited this sync (locked, or changed meanwhile). */
    skipped: string[];
  };
  /** Skills and files of a later source that an earlier one has; the first source wins. */
  shadowed: { skill: string; winner: string; loser: string }[];
  /** Skills whose name changed upstream only in case or Unicode form: the same skill, renamed. */
  renamed: { from: string; to: string }[];
  edited: { source: string; skill: string; files: string[] }[];
  held: { source: string; reason: string; files: string[] }[];
  /**
   * Updates not applied: held for review, held because the copy is edited, or made to a skill
   * you forked (said by the sync that first sees them; `status` keeps saying it).
   */
  pending: {
    source: string;
    skill: string;
    reason: "review" | "edited" | "fork";
    files: string[];
  }[];
  targets: TargetReport[];
  hooks: HookRun[];
  warnings: string[];
  errors: string[];
}
