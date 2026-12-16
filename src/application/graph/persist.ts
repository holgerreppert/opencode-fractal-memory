import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { CodeGraph, type GraphJSON } from "./graph";
import { memLog, writeGraphLog } from "../../logging";

export const GRAPH_CACHE_DIR = join(homedir(), ".config", "opencode", "graph-cache");

/** Effective cache dir. The OPENCODE_GRAPH_CACHE_DIR env override exists so
 *  tests (freshness / build-guard) point at a temp dir instead of writing
 *  real artifacts into ~/.config/opencode/graph-cache (they polluted it with
 *  /tmp/graph-freshness-* rooted files). Read lazily at every call so tests
 *  can set the env var after module load. */
function cacheDir(): string {
  return process.env.OPENCODE_GRAPH_CACHE_DIR || GRAPH_CACHE_DIR;
}

let cacheEnabled = true;

export function setGraphCacheEnabled(enabled: boolean): void {
  cacheEnabled = enabled;
}

function cachePathFor(root: string): string {
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 16);
  return join(cacheDir(), `${hash}.json`);
}

interface GraphCacheFile {
  version: 5;
  root: string;
  savedAt: number;
  graph: GraphJSON;
}

export interface CachedGraphInfo {
  root: string;
  savedAt: number;
  nodes: number;
  edges: number;
}

// Inventory of every persisted graph (one per project root) — used by the
// management app's graph tab to offer a per-project dropdown that reuses the
// graphs the plugin already builds/maintains during opencode sessions.
export function listCachedGraphs(): CachedGraphInfo[] {
  if (!cacheEnabled) return [];
  try {
    if (!existsSync(cacheDir())) return [];
    const out: CachedGraphInfo[] = [];
    for (const f of readdirSync(cacheDir())) {
      if (!f.endsWith(".json") || f.endsWith(".tmp")) continue;
      try {
        const payload = JSON.parse(readFileSync(join(cacheDir(), f), "utf-8")) as GraphCacheFile;
        if (payload.version !== 5 || !payload.root) continue;
        const graph = CodeGraph.fromJSON(payload.graph);
        out.push({
          root: payload.root,
          savedAt: payload.savedAt,
          nodes: graph.nodeCount(),
          edges: graph.edgeCount(),
        });
      } catch {
        // skip corrupt/partial cache files
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function saveGraphCache(root: string, graph: CodeGraph): boolean {
  if (!cacheEnabled) return false;
  try {
    if (!existsSync(cacheDir())) mkdirSync(cacheDir(), { recursive: true });
    const target = cachePathFor(root);
    const tmp = `${target}.tmp`;
    const payload: GraphCacheFile = {
      version: 5,
      root,
      savedAt: Date.now(),
      graph: graph.toJSON(),
    };
    writeFileSync(tmp, JSON.stringify(payload), "utf-8");
    renameSync(tmp, target);
    return true;
  } catch (err) {
    memLog("warn", "graph", "saveGraphCache failed", { error: String(err) });
    return false;
  }
}

export function loadGraphCache(root: string): CodeGraph | null {
  if (!cacheEnabled) return null;
  try {
    const target = cachePathFor(root);
    if (!existsSync(target)) return null;
    const raw = readFileSync(target, "utf-8");
    const payload = JSON.parse(raw) as GraphCacheFile;
    if (payload.version !== 5 || payload.root !== root) return null;
    const graph = CodeGraph.fromJSON(payload.graph);
    if (graph.nodeCount() < 10) return null;
    memLog("info", "graph", "loadGraphCache hit", {
      root,
      nodes: graph.nodeCount(),
      edges: graph.edgeCount(),
      hashedFiles: Object.keys(graph.fileHashes).length,
      savedAt: new Date(payload.savedAt).toISOString(),
    });
    writeGraphLog("info", "Graph cache loaded", {
      nodes: graph.nodeCount(),
      edges: graph.edgeCount(),
      savedAt: new Date(payload.savedAt).toISOString(),
    });
    return graph;
  } catch (err) {
    memLog("warn", "graph", "loadGraphCache failed, ignoring", { error: String(err) });
    return null;
  }
}
