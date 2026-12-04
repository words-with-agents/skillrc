// What the sync engine works on: a plan of sources, forks and hooks that the program reads from
// its own config, and the host that supplies it along with everything else the program decides.
import type { State } from "./state.ts";

/** Kinds of single files a source can provide, besides skills. */
export const FILE_KINDS = ["instructions", "subagents", "commands"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

/**
 * Kinds of definition files a source can provide, vendored like files but never linked: their
 * entries are merged into each agent's own config (entrysync.ts). Only the root plan's
 * sources may set them, since an MCP server or a hook runs a command.
 */
const DEFINITION_KINDS = ["mcp", "agentHooks"] as const;

/** Every kind of item a source keeps besides skills. */
export const ITEM_KINDS = [...FILE_KINDS, ...DEFINITION_KINDS] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export const isFileKind = (kind: string): kind is FileKind =>
  FILE_KINDS.some((each) => each === kind);

export const isItemKind = (kind: string): kind is ItemKind =>
  ITEM_KINDS.some((each) => each === kind);

/** Where an agent keeps its MCP servers: a file and the key that holds them. */
export interface McpCell {
  file: () => string;
  /** `json` also covers a `.jsonc` file the cell picks, which is edited as JSONC. */
  format: "json" | "jsonc" | "toml";
  /** The key path of the servers object, such as `["mcpServers"]`. */
  key: readonly string[];
}

/**
 * How the program gives an agent its hooks:
 * - `plugin`: a plugin folder the program owns (Claude Code);
 * - `file`: a hooks.json whose groups keep their slots, since the agent keys approval by position
 *   (Codex);
 * - `entries`: marked entries under `hooks` in a JSON file the agent shares with the user, each
 *   added, changed or removed alone (Gemini CLI, Cursor);
 * - `files`: one owned file per definition (Grok).
 */
export type AgentHooksCell =
  | { style: "plugin" }
  | { style: "file"; file: () => string }
  | {
      style: "entries";
      file: () => string;
      format: "json" | "jsonc";
      /** Top-level keys a file the program creates starts with. */
      seed?: Readonly<Record<string, unknown>>;
    }
  | { style: "files"; dir: () => string; prefix: string };

export interface AgentKinds {
  /** The agent's config folder, with the overrides the agent and `skills` honor. */
  home: () => string;
  instructions?: () => string;
  subagents?: () => string;
  commands?: () => string;
  mcp?: McpCell;
  agentHooks?: AgentHooksCell;
}

/** Where an agent reads its global skills, and which agents read them there. */
export interface AgentTarget {
  /** Global skills folder. */
  dir: string;
  /** Agents that read it. */
  agents: string[];
  /** Other agent folders that are links to this one, so they show the same skills. */
  aliases?: string[];
}

export type UpdateMode = "auto" | "review";

export interface SourceCommon {
  id: string;
  /** For a source an extended manifest declares: the root manifest's `extends` entry it came through. */
  via?: number;
  /** Glob of skill folders inside the source, e.g. `skills/*`. */
  skills?: string;
  include?: string[];
  exclude?: string[];
  /**
   * Files of each kind the source gives agents: a glob inside the source for each agent id. An
   * `mcp` file goes to every agent, under the id `*`.
   */
  files?: FileSpecs;
  update: UpdateMode;
  /** The manifest that declared the source. */
  origin: string;
}

export type FileSpecs = Partial<Record<ItemKind, Record<string, string>>>;

/** A git repository you work in: updated with fetch + fast-forward, linked in place. */
export interface CloneSource extends SourceCommon {
  kind: "clone";
  git: string;
  ref?: string;
  path: string;
  adopt: boolean;
  /**
   * Follow links that lead out of the clone, for discovery and linking. Only the root manifest
   * sets it: a clone's links come from whoever pushes to the repository.
   */
  followLinks: boolean;
}

/** A git repository the program keeps a copy of. */
export interface GitSource extends SourceCommon {
  kind: "git";
  git: string;
  ref?: string;
}

/** A site serving `/.well-known/agent-skills/index.json`. */
export interface IndexSource extends SourceCommon {
  kind: "index";
  index: string;
}

export interface NpmSource extends SourceCommon {
  kind: "npm";
  npm: string;
  registry?: string;
  /** Send NPM_TOKEN to this registry: false when only an extended manifest names it. */
  sendToken: boolean;
}

/** A folder on this machine, linked in place. */
export interface LocalSource extends SourceCommon {
  kind: "local";
  local: string;
  adopt: boolean;
}

export type Source = CloneSource | GitSource | IndexSource | NpmSource | LocalSource;
export type VendoredSource = GitSource | IndexSource | NpmSource;
export type InPlaceSource = CloneSource | LocalSource;

/** Kinds copied into the store, rather than linked where they are. */
export const isVendoredKind = (kind: Source["kind"]): kind is VendoredSource["kind"] =>
  kind === "git" || kind === "index" || kind === "npm";

export const isVendored = (source: Source): source is VendoredSource => isVendoredKind(source.kind);

export interface Hook {
  name: string;
  run: string;
  /** `<source>:<glob>` patterns; the hook runs when a matching file changed. */
  on: string[];
}

export interface Fork {
  from: string;
  path: string;
  upstream?: "git" | "index";
  /** The upstream commit the fork was last merged with. Without one, merge starts from nothing in common. */
  base?: string;
}

/** The root of a plan: what the user's own file says, besides the sources it pulls in. */
export interface PlanRoot {
  file: string;
  agents: "all" | string[];
  /** The sources the root file declares itself. */
  sources: Source[];
  forks: Record<string, Fork>;
  hooks: Hook[];
  hub?: string;
  report?: { run: string };
}

/** A plan the program read, with every source it pulls in. */
export interface Plan {
  root: PlanRoot;
  /** Root sources first, then each extended file's, in order. */
  sources: Source[];
  warnings: string[];
  /** Extended files that could not be fetched or read: the sources they declare are unknown. */
  failed?: string[];
}

/** What a sync asks of the program that runs it. */
export interface SyncHost {
  /**
   * Reads the plan, inside the lock and the watchdog. Throws to stop the sync. `name` is what the
   * report's `manifest` says. On abort, stop work and settle; the lock stays held until the
   * callback settles.
   */
  load(ctx: {
    offline: boolean;
    dryRun: boolean;
    signal: AbortSignal;
    /** Where a dry run fetches remote files, so the real cache never moves. */
    cacheRoot?: string;
    only?: string;
    warnings: string[];
  }): Promise<{ plan: Plan; name: string }>;
  /** The global skills folders the plan's agents read. */
  targets(agents: PlanRoot["agents"], signal: AbortSignal): Promise<AgentTarget[]>;
  /** Global skills folders that are not targets now, where links made earlier may remain. */
  formerTargets(targets: readonly AgentTarget[]): string[];
  /**
   * For a former folder, the current targets that took its place. A skill stays in the former
   * folder while one of them has no usable copy of it. Without this, former folders are emptied.
   */
  replacementTargets?(targets: readonly AgentTarget[]): Map<string, Set<string>>;
  /** Where each agent reads each kind of file, by agent id. */
  kinds: Readonly<Record<string, AgentKinds>>;
  /** Warnings a sync that is not a dry run adds, such as a timer whose schedule drifted. */
  notes?(plan: Plan, state: State): string[];
  /** Variables a plan hook's command gets besides `<PROGRAM>_HOOK` and `<PROGRAM>_CHANGED`. */
  hookEnv?(hook: Hook, changed: string): Record<string, string>;
  /** Publishes host-specific state under the lock before report.run and hub posting. Not run in previews. */
  beforeReport?(plan: Plan, signal: AbortSignal): Promise<void>;
  /** An optional compatibility alias for the program version; cannot replace a report field. */
  legacyVersionKey?: string;
  /** The command messages tell the user to run, such as the program's name. */
  command: string;
  version: string;
}

/** A change to the forks the plan records. */
export type ForkChange =
  | { key: string; base: string }
  | {
      name: string;
      fork: Fork;
      /** The source whose "exclude" gets `name`. */
      exclude?: string;
    };

/**
 * Where a ForkChange goes. It is returned before any file moves, so a plan that can't take the
 * change stops the command first.
 */
export interface PlanEdit {
  file: string;
  /** The file is in a working clone: the change reaches this machine once it is pushed. */
  push: boolean;
  /** Throws unless the file takes the change. */
  check(): void;
  save(): void;
}
