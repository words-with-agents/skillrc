export interface CodexModelDefaults {
  contextWindow?: number;
  autoCompact?: number;
  reasoning?: string;
  verbosity?: "low" | "medium" | "high";
  toolOutput?: number;
}

export interface CatalogOverrides {
  context_window?: number | null;
  max_context_window?: number | null;
  auto_compact_token_limit?: number | null;
  default_reasoning_level?: string | null;
  default_verbosity?: string | null;
  truncation_policy?: { mode: string; limit: number };
}

export interface CatalogModel extends CatalogOverrides {
  supported_reasoning_levels?: readonly { effort: string }[];
  support_verbosity?: boolean;
}

/** Return a new entry so the provider's catalog stays available for resets. */
export function codexModelWith<T extends CatalogModel>(
  model: T,
  defaults: CodexModelDefaults,
): Omit<T, keyof CatalogOverrides> & CatalogOverrides {
  const { contextWindow, autoCompact, reasoning, verbosity, toolOutput } = defaults;
  const result = { ...model };
  for (const tokens of [contextWindow, autoCompact, toolOutput]) {
    if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens <= 0))
      throw new RangeError("Token budgets must be positive integers");
  }
  if (contextWindow !== undefined) {
    const max = model.max_context_window ?? model.context_window;
    if (!max || contextWindow > max) throw new RangeError("Context window exceeds model capacity");
    result.context_window = contextWindow;
    result.max_context_window = contextWindow;
  }
  if (autoCompact !== undefined) {
    const window = result.context_window ?? result.max_context_window;
    if (window && autoCompact > Math.floor((window * 9) / 10))
      throw new RangeError("Compaction exceeds 90% of the window");
    result.auto_compact_token_limit = autoCompact;
  }
  if (reasoning && !model.supported_reasoning_levels?.some((level) => level.effort === reasoning))
    throw new RangeError("Unsupported reasoning effort");
  if (verbosity && !model.support_verbosity) throw new RangeError("Unsupported verbosity");
  if (reasoning) result.default_reasoning_level = reasoning;
  if (verbosity) result.default_verbosity = verbosity;
  if (toolOutput !== undefined) result.truncation_policy = { mode: "tokens", limit: toolOutput };
  return result;
}
