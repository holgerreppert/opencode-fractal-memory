import { Database } from "bun:sqlite";
import type { MemoryScope, MemoryNode, MemoryNodeLevel } from "./types";
import type { SqliteNode } from "./queries/base";
import { rowToNode } from "./queries/base";
import { withRetry } from "./utils";
import { getHNSWIndex } from "../infrastructure/vector/hnsw-index";
import { removeBM25Index } from "./queries/search-helpers";
import { queryDeleteLinks } from "./queries/links";
import { queryDeleteTemporalEdgesForNode } from "./queries/temporal-edges";
import { deleteEdgesForNode } from "./queries/node-edges";

/**
 * Bulk-delete rows referencing node ids — the per-id `deleteNode` path does
 * this (links, temporal edges, BM25); the raw bulk DELETEs below used to skip
 * it and leak orphans (audit 2026-12-20: 11 bm25_index + 11 bm25_doc_stats +
 * 2 temporal_edges orphans from expired/pruned nodes).
 */
function purgeDependentRows(db: Database, ids: string[]): void {
  for (const id of ids) {
    queryDeleteLinks(db, id);
    queryDeleteTemporalEdgesForNode(db, id);
    deleteEdgesForNode(db, id);
    removeBM25Index(db, id);
  }
}

/**
 * Structural nodes are never TTL-purged, regardless of `expires_at`. This
 * cannot be expressed as "skip sticky" (the deliberate choice documented in
 * context-compression/sweep.ts: contexthistory chain nodes are sticky AND
 * must expire), so the label families that form the memory skeleton — rules,
 * arch branches, the project hub root — are exempted explicitly.
 */
const STRUCTURAL_EXEMPT = "(label IS NULL OR (label NOT LIKE 'rule:%' AND label NOT LIKE 'arch:%' AND label <> 'fact:opencode-fractal-memory-hub'))";

export async function getExpiredNodes(
  getDb: (scope: MemoryScope) => Promise<Database>,
  scope: MemoryScope | "all" = "all",
  projectName?: string
): Promise<MemoryNode[]> {
  const scopes: MemoryScope[] = scope === "all" ? ["global", "project"] : [scope];
  const expired: MemoryNode[] = [];
  const now = Date.now();

  for (const s of scopes) {
    const db = await getDb(s);
    const projectFilter = projectName !== undefined && s === "project";
    const sql = `SELECT * FROM memory_nodes WHERE expires_at IS NOT NULL AND expires_at <= ? AND (type IS NULL OR type != 'skill') AND ${STRUCTURAL_EXEMPT}${projectFilter ? " AND project_name = ?" : ""}`;
    const params: (string | number)[] = [now];
    if (projectFilter) params.push(projectName);
    const rows = db.query(sql).all(...params) as SqliteNode[];
    expired.push(...rows.map(rowToNode));
  }

  return expired;
}

export async function deleteExpiredNodes(
  getDb: (scope: MemoryScope) => Promise<Database>,
  scope: MemoryScope | "all" = "all",
  projectName?: string
): Promise<number> {
  const scopes: MemoryScope[] = scope === "all" ? ["global", "project"] : [scope];
  let deleted = 0;

  for (const s of scopes) {
    const db = await getDb(s);
    const projectFilter = projectName !== undefined && s === "project";
    const where = `expires_at IS NOT NULL AND expires_at <= ? AND (type IS NULL OR type != 'skill') AND ${STRUCTURAL_EXEMPT}${projectFilter ? " AND project_name = ?" : ""}`;
    const params: (string | number)[] = [Date.now()];
    if (projectFilter) params.push(projectName);
    // Collect ids first so dependent rows (BM25, links, temporal edges) can be
    // purged — a bare DELETE FROM memory_nodes leaked orphans.
    const ids = (db.query(`SELECT id FROM memory_nodes WHERE ${where}`).all(...params) as { id: string }[]).map((r) => r.id);
    if (ids.length === 0) continue;
    const result = db.run(`DELETE FROM memory_nodes WHERE ${where}`, params);
    purgeDependentRows(db, ids);
    deleted += Number(result.changes);
  }

  return deleted;
}

export async function pruneNodes(
  deps: {
    getDb: (scope: MemoryScope) => Promise<Database>;
    listNodes: (scope: MemoryScope | "all", level?: MemoryNodeLevel, limit?: number, offset?: number, includeExpired?: boolean, projectName?: string) => Promise<MemoryNode[]>;
  },
  scope: MemoryScope | "all",
  options: {
    minAccessCount?: number | undefined;
    maxAgeDays?: number | undefined;
    minImportance?: number | undefined;
    excludeSticky?: boolean | undefined;
    excludeCore?: boolean | undefined;
    dryRun?: boolean | undefined;
  } = {},
  projectName?: string
): Promise<{ prunable: MemoryNode[]; pruned: number }> {
  const {
    minAccessCount = 0,
    maxAgeDays = 90,
    minImportance = 0,
    excludeSticky = true,
    excludeCore = true,
    dryRun = true,
  } = options;

  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
  const cutoffTime = Date.now() - maxAgeMs;
  const scopes: MemoryScope[] = scope === "all" ? ["global", "project"] : [scope];

  const prunable: MemoryNode[] = [];
  const coreLabels = new Set(["persona", "human", "current-state", "project"]);

  for (const s of scopes) {
    const nodes = await deps.listNodes(s, undefined, undefined, undefined, undefined, projectName);

    for (const node of nodes) {
      if (excludeSticky && node.sticky) continue;

      if (excludeCore && node.label && coreLabels.has(node.label)) continue;

      if (node.importance >= 0.9) continue;

      const isLowAccess = node.accessCount <= minAccessCount;
      const isStale = node.updatedAt.getTime() < cutoffTime;
      const isLowImportance = node.importance < minImportance;

      if ((isLowAccess || isStale) && isLowImportance) {
        prunable.push(node);
      }
    }
  }

  let pruned = 0;
  if (!dryRun && prunable.length > 0) {
    const byScope = new Map<MemoryScope, string[]>();
    for (const node of prunable) {
      const list = byScope.get(node.scope);
      if (list) list.push(node.id);
      else byScope.set(node.scope, [node.id]);
    }
    const hnsw = getHNSWIndex();
    for (const [s, ids] of byScope) {
      const db = await deps.getDb(s);
      const placeholders = ids.map(() => "?").join(",");
      await withRetry(() => db.run(`DELETE FROM memory_nodes WHERE id IN (${placeholders})`, ids));
      purgeDependentRows(db, ids);
      for (const id of ids) {
        await hnsw.removeNode(s, id);
      }
      pruned += ids.length;
    }
  }

  return { prunable, pruned };
}
