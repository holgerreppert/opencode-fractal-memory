/**
 * The model context window this plugin budgets against (opencode's default
 * 128k). SINGLE SOURCE OF TRUTH — tools, hooks, TUI and pressure tracking
 * import it here; never re-declare `128000` locally (the persisted
 * `context_limit` config row mirrors this value).
 */
export const CONTEXT_LIMIT = 128000;
