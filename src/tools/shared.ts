import type { MemoryScope, MemoryStore } from "../storage/sqlite";
import type { MemoryNode } from "../memory";
import { estimateTokens } from "../infrastructure/llm/embeddings";
import { trigramJaccard } from "../application/command-compression/dedup";

// Single source of truth: src/context-limit.ts (re-exported for the tools
// layer and the root src/tools.ts barrel).
import { CONTEXT_LIMIT } from "../context-limit";
export { CONTEXT_LIMIT };
export const WARN_THRESHOLD = 0.8;
export const MAX_RECENT_CALLS = 50;
const TOKEN_CAP_CHARS = 2000;

export const recentCalls: string[] = [];
export let pruneCallCounter = 0;
export const lastSearchResults: Array<{ id: string; label: string | undefined; scope: MemoryScope }> = [];

export function normalizeScope(
  scope: string | undefined,
  fallback: "all" | "global" | "project" = "all",
): "all" | "global" | "project" {
  return (scope ?? fallback) as "all" | "global" | "project";
}

export function boundedContentTokens(content: string | undefined, summary: string | null | undefined): number {
  return estimateTokens(summary ?? (content ?? "").slice(0, TOKEN_CAP_CHARS));
}

/**
 * Agents routinely prepend the scope to the label itself ("project:rule:x",
 * "global:fact:y" — ~180 failures all-time) as if it were a namespaced id.
 * Labels are stored bare; scope is a separate arg. Strip any leading
 * scope prefixes (repeatedly — we've seen "project:project:…") so the
 * lookup still succeeds. Returns the input unchanged when no prefix.
 */
export function stripScopePrefix(label: string): string {
  let out = label.trim();
  while (out.startsWith("project:") || out.startsWith("global:")) {
    out = out.slice(out.indexOf(":") + 1);
  }
  return out;
}

/**
 * Cross-scope label resolution. Injected memory blocks and the rating
 * invitation (`learn(mode="rate", label=...)`) don't carry scope, so agents
 * routinely omit it while tool defaults say "project" — a global node
 * (e.g. rule:feature:*) then used to hard-fail with "Memory node not found:
 * project:<label>". Try the preferred scope first (deterministic when a label
 * exists in both scopes), then the other; scope "all" tries project then
 * global. On a total miss, throw with up to 3 trigram-similar labels so a
 * hallucinated or mistyped label is self-correcting instead of a dead end.
 */
export async function resolveNodeByLabel(
  store: MemoryStore,
  label: string,
  preferredScope: string = "project",
): Promise<MemoryNode> {
  const order: MemoryScope[] = preferredScope === "global" ? ["global", "project"] : ["project", "global"];
  // Forgiving: retry with scope prefixes stripped before giving up. The bare
  // label is tried first so an actual "project:"-prefixed label still wins.
  const candidates = label === stripScopePrefix(label) ? [label] : [label, stripScopePrefix(label)];
  let lastError: unknown = null;
  for (const candidate of candidates) {
    for (const scope of order) {
      try {
        return await store.getNodeByLabel(scope, candidate);
      } catch (err) {
        lastError = err;
      }
    }
  }
  const allNodes = await store.listNodes("all", undefined, 200).catch(() => [] as MemoryNode[]);
  const needle = label.toLowerCase();
  const similar = allNodes
    .filter((n): n is MemoryNode & { label: string } => Boolean(n.label))
    .map(n => ({ n, sim: trigramJaccard(needle, n.label.toLowerCase()) }))
    .filter(x => x.sim >= 0.25)
    .sort((a, b) => b.sim - a.sim)
    .slice(0, 3)
    .map(x => `${x.n.label} (${x.n.scope})`);
  // The final attempt is always the non-preferred scope, so its raw
  // "not found: global:<label>" made an explicit scope=project call claim a
  // global lookup (agents then retried scope variants of a label that exists
  // nowhere). Say which scopes were actually tried; genuine errors from the
  // lookups (e.g. validateLabel's `Invalid label …`) surface verbatim.
  const notFoundShape = lastError instanceof Error && lastError.message.startsWith("Memory node not found: ");
  const base = notFoundShape || !(lastError instanceof Error)
    ? `Memory node not found: ${label} (searched scopes: ${order.join(", ")})`
    : lastError.message;
  throw new Error(similar.length > 0 ? `${base} — similar: ${similar.join(", ")}` : base);
}

export async function resolveNode(
  store: MemoryStore,
  args: { id?: string | undefined; label?: string | undefined; scope?: string | undefined }
): Promise<MemoryNode> {
  if (args.id) {
    try {
      return await store.getNode(args.id);
    } catch { /* Try prefix fallback */
      const prefixNode = await store.getNodeByPrefix(args.id);
      if (prefixNode) {
        return prefixNode;
      }
      throw new Error(`Memory node not found: ${args.id}`);
    }
  }
  if (args.label) {
    return await resolveNodeByLabel(store, args.label, args.scope ?? "project");
  }
  throw new Error("Must provide either id or label");
}

export function wrapWithContextWarning(result: string, extraTokens = 0): string {
  const tokens = estimateTokens(result) + extraTokens;
  const ratio = tokens / CONTEXT_LIMIT;
  
  if (ratio >= WARN_THRESHOLD) {
    return result + `\n\n---\n⚠️ Context at ${(ratio * 100).toFixed(0)}% (~${tokens.toLocaleString()} tokens). Run memory(mode="compress") to create summaries.`;
  }
  
  return result;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function wrapWithTracking(toolDef: any, store: MemoryStore | undefined | null, toolName: string): typeof toolDef {
  if (!store) return toolDef;
  const originalExecute = toolDef.execute;
  if (!originalExecute) return toolDef;

  toolDef.execute = async (...args: unknown[]) => {
    let contextWarning: boolean;
    let result: unknown;
    const startTime = performance.now();

    try {
      result = await originalExecute(...args);
      const durationMs = performance.now() - startTime;
      const resultStr = typeof result === "string" ? result : JSON.stringify(result);
      const tokens = estimateTokens(resultStr);
      contextWarning = tokens / CONTEXT_LIMIT >= WARN_THRESHOLD;

      recentCalls.push(toolName);
      if (recentCalls.length > MAX_RECENT_CALLS) {
        recentCalls.shift();
      }

      pruneCallCounter++;
      if (pruneCallCounter >= 100) {
        pruneCallCounter = 0;
        try {
          await store.pruneUsageLog?.();
        } catch { /* ignore */ }
      }

      await store.logToolCall?.(toolName, tokens, contextWarning, true, durationMs);
    } catch (err) {
      const durationMs = performance.now() - startTime;
      try {
        await store.logToolCall?.(toolName, 0, false, false, durationMs);
      } catch { /* tracking must never mask the real error */ }
      throw err;
    }

    return result;
  };

  return toolDef;
}