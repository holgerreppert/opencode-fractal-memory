/**
 * Freshness gate for the code graph — closes the drift gap.
 *
 * The graph is updated eagerly only by the edit/write hook (single-file
 * re-extract). Everything else can silently drift it: `shell` mutations
 * (git checkout/apply, formatters, codegen) bypass the hook entirely, and
 * consumers that read `getActiveGraph()` directly (search hints, read
 * preambles, edit checks, refactor impact) previously served whatever was
 * built last — even the `graph` tool itself only catch-up-built when NO
 * graph existed yet.
 *
 * Instead of a file watcher (expensive, error-prone, and the ecosystem has
 * converged on hash-based invalidation: Codebase-Memory XXH3 per-file
 * re-index, code-graph-mcp Merkle dirty + query-time reindex, tsserver
 * invalidate-on-event then rebuild lazily), producers MARK the graph dirty
 * (cheap boolean, logged on first transition only) and consumers lazily
 * run a hash-diff catch-up on their next read: `incrementalBuildGraph`
 * re-extracts only files whose sha16 changed — a near-no-op when nothing
 * did. Correctness therefore holds for ANY mutation source, because every
 * read path re-checks instead of trusting the eager hook.
 */
import { getActiveGraph, incrementalBuildGraph } from "./build";
import type { CodeGraph } from "./graph";
import { memLog, writeGraphLog } from "../../logging";

export interface FreshnessResult {
  ran: boolean;
  reason: "clean" | "no-root" | "no-graph" | "rebuilt" | "failed";
  newFiles?: number;
  ms?: number;
}

let graphDirty = false;
let dirtyRoot: string | null = null;
let dirtyMaxFiles = 5_000;

/** Mark the graph stale. Cheap — logs only the first (false→true) transition. */
export function markGraphDirty(root: string, reason: string, maxFiles = 5_000): void {
  const first = !graphDirty;
  graphDirty = true;
  dirtyRoot = root;
  dirtyMaxFiles = maxFiles;
  if (first) {
    writeGraphLog("info", "Graph marked dirty", { reason });
  } else {
    memLog("debug", "graph", "Graph already dirty — additional mark", { reason });
  }
}

export function isGraphDirty(): boolean {
  return graphDirty;
}

/**
 * Lazy hash-diff catch-up. No-op when clean. Requires an active graph:
 * when none exists yet there is nothing to be stale about — every build
 * path (ensureBackgroundGraph temp-swap, cache load, full buildGraph)
 * runs incrementalBuildGraph internally, so the fresh build catches up
 * by itself.
 */
export async function ensureGraphFresh(root?: string, maxFiles?: number): Promise<FreshnessResult> {
  if (!graphDirty) return { ran: false, reason: "clean" };
  const target = root ?? dirtyRoot;
  graphDirty = false; // capture the mark — a failure below re-sets it
  if (!target) return { ran: false, reason: "no-root" };
  const graph = getActiveGraph();
  if (!graph) return { ran: false, reason: "no-graph" };
  const result = catchUpGraph(graph, target, maxFiles ?? dirtyMaxFiles);
  if (result.reason === "failed") graphDirty = true; // stay dirty — next read retries
  return result;
}

/** Hash-diff refresh against an explicit graph (exported for tests). */
export function catchUpGraph(graph: CodeGraph, root: string, maxFiles = 5_000): FreshnessResult {
  const started = Date.now();
  try {
    const result = incrementalBuildGraph(graph, root, maxFiles);
    const ms = Date.now() - started;
    writeGraphLog("info", "Graph catch-up (hash diff)", {
      root,
      newFiles: result.newFiles,
      fileCount: result.fileCount,
      ms,
    });
    return { ran: true, reason: "rebuilt", newFiles: result.newFiles, ms };
  } catch (error) {
    writeGraphLog("warn", "Graph catch-up failed", { root, error: String(error) });
    return { ran: false, reason: "failed" };
  }
}
