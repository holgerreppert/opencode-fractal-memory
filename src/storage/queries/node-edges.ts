import type { Database } from "bun:sqlite";
import { memLog } from "../../logging";

/**
 * n:m node_edges access layer (migration v42, plan task:n-m-node-links-implementation-2026-12-29).
 *
 * Rules (skill:sqlite-migration-safety):
 * - Positional `?` params ONLY — bun:sqlite named object keys WITHOUT the `:`
 *   prefix bind NULL silently (fail-open guards).
 * - Cycle guard runs inside the SAME transaction as the parent-edge insert.
 * - Edge direction: from_id = child, to_id = parent (kind='parent').
 */

export type EdgeKind = "parent" | "relates" | "supersedes" | "derives" | "references";

interface EdgeRow {
  from_id: string;
  to_id: string;
  kind: string;
  weight: number;
  metadata: string | null;
  created_at: number;
}

/** Resolve a parent_ids entry that may be an id OR a label (same COALESCE as the v42 backfill). */
export function resolveEdgeTarget(db: Database, value: string): string | null {
  const row = db
    .query("SELECT id FROM memory_nodes WHERE id = ? UNION SELECT id FROM memory_nodes WHERE label = ? LIMIT 1")
    .get(value, value) as { id: string } | null;
  return row?.id ?? null;
}

/** Insert one edge. No cycle check — callers must run assertNoParentCycle first for kind='parent'. */
export function addEdge(
  db: Database,
  fromId: string,
  toId: string,
  kind: EdgeKind = "parent",
  weight: number = 1.0,
  metadata?: string | null,
): void {
  // ON CONFLICT DO NOTHING (not INSERT OR IGNORE): OR IGNORE also swallows CHECK
  // violations, which would silently drop self-edges instead of throwing.
  db.run(
    "INSERT INTO node_edges (from_id, to_id, kind, weight, metadata) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
    [fromId, toId, kind, weight, metadata ?? null],
  );
}

/**
 * Cycle guard for kind='parent' edges. Walks UP from each new parent through
 * existing parent edges; rejects if the new child is ever reached (a direct-edge
 * check would wrongly reject legitimate grandparent links).
 * Must be called in the SAME transaction as the inserts.
 * Returns true if the insert would create a cycle (caller must throw/abort).
 */
export function wouldCreateParentCycle(db: Database, newChildId: string, newParentIds: string[]): boolean {
  for (const parentId of newParentIds) {
    const hit = db
      .query(
        `WITH RECURSIVE anc(id) AS (
           SELECT ?
           UNION
           SELECT e.to_id FROM node_edges e JOIN anc ON e.from_id = anc.id
           WHERE e.kind = 'parent'
         )
         SELECT 1 FROM anc WHERE id = ? LIMIT 1`,
      )
      .get(parentId, newChildId) as { 1: number } | null;
    if (hit) return true;
  }
  return false;
}

/**
 * Replace all kind='parent' edges of a child (update path).
 * parentIds entries may be ids OR labels; unresolved entries are skipped
 * (cache semantics: parent_ids JSON stays untouched — this only syncs edges).
 * MUST be called inside an open transaction.
 */
export function replaceParentEdges(db: Database, childId: string, parentIds: string[]): void {
  const resolved: string[] = [];
  for (const value of parentIds) {
    const id = resolveEdgeTarget(db, value);
    if (id && id !== childId && !resolved.includes(id)) resolved.push(id);
  }
  if (resolved.length === 0) {
    db.run("DELETE FROM node_edges WHERE from_id = ? AND kind = 'parent'", [childId]);
    return;
  }
  if (wouldCreateParentCycle(db, childId, resolved)) {
    throw new Error(`cycle rejected: parent change for ${childId} would create a parent cycle`);
  }
  // Diff instead of wipe+reinsert: preserves created_at for unchanged edges.
  const existing = db
    .query("SELECT to_id FROM node_edges WHERE from_id = ? AND kind = 'parent'")
    .all(childId) as Array<{ to_id: string }>;
  const existingSet = new Set(existing.map((r) => r.to_id));
  const nextSet = new Set(resolved);
  for (const old of existing) {
    if (!nextSet.has(old.to_id)) {
      db.run("DELETE FROM node_edges WHERE from_id = ? AND to_id = ? AND kind = 'parent'", [childId, old.to_id]);
    }
  }
  for (const id of resolved) {
    if (!existingSet.has(id)) addEdge(db, childId, id, "parent");
  }
}

/**
 * Forward-ref resolver (R1): a node with `label` was just created — other nodes'
 * parent_ids may reference that label (unresolvable until now, so they have no
 * edge while the cache walk resolved them lazily at read time). Re-resolve their
 * parent edges so edge reads match cache reads. Mirrors queries/links.ts
 * queryUpdateLinksForNewNode for kind='parent'.
 *
 * - Label-gated: only runs on labeled creates; the LIKE is a prefilter over the
 *   parent_ids column (membership re-verified by replaceParentEdges).
 * - Same-db only — identical scope limitation as resolveEdgeTarget/v42 backfill.
 * - Cycle caused by ANOTHER node's stale forward-ref must not fail this create:
 *   replaceParentEdges validates the cycle BEFORE mutating, so catch-and-skip
 *   leaves that row's edges untouched (cache keeps its tolerated cycle).
 */
export function resolvePendingParentLabels(db: Database, label: string, newId: string): void {
  const rows = db
    .query(
      `SELECT id, parent_ids FROM memory_nodes
       WHERE parent_ids IS NOT NULL AND json_valid(parent_ids)
         AND parent_ids LIKE ? AND id != ?`,
    )
    .all(`%"${label}"%`, newId) as Array<{ id: string; parent_ids: string }>;
  for (const row of rows) {
    let parents: unknown;
    try {
      parents = JSON.parse(row.parent_ids);
    } catch {
      continue;
    }
    if (!Array.isArray(parents) || !parents.includes(label)) continue; // LIKE prefilter miss
    try {
      replaceParentEdges(db, row.id, parents as string[]);
    } catch (e) {
      memLog("warn", "node-edges", "forward-ref cycle skipped on create", {
        referrer: row.id,
        label,
        newId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

/** Parents of a node — PK direction (from_id, to_id). */
export function getParents(db: Database, childId: string, kind?: EdgeKind): EdgeRow[] {
  return kind
    ? (db.query("SELECT * FROM node_edges WHERE from_id = ? AND kind = ? ORDER BY created_at").all(childId, kind) as EdgeRow[])
    : (db.query("SELECT * FROM node_edges WHERE from_id = ? ORDER BY created_at").all(childId) as EdgeRow[]);
}

/** Children of a node — via composite reverse index idx_edges_to (to_id, from_id, kind). */
export function getChildren(db: Database, parentId: string, kind?: EdgeKind): EdgeRow[] {
  return kind
    ? (db.query("SELECT * FROM node_edges WHERE to_id = ? AND kind = ? ORDER BY created_at").all(parentId, kind) as EdgeRow[])
    : (db.query("SELECT * FROM node_edges WHERE to_id = ? ORDER BY created_at").all(parentId) as EdgeRow[]);
}

/**
 * Batch parent lookup (API list routes — avoids N+1): one query per chunk,
 * childId → parent ids in created_at order. Ids without edges are ABSENT from
 * the map (callers treat absence as "no parents"). Chunks stay under SQLite's
 * bound-variable limit; positional `?` only (module rule).
 */
export function getParentsMany(db: Database, childIds: string[], kind: EdgeKind = "parent"): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (childIds.length === 0) return out;
  const CHUNK = 500;
  for (let i = 0; i < childIds.length; i += CHUNK) {
    const chunk = childIds.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = db
      .query(`SELECT from_id, to_id FROM node_edges WHERE kind = ? AND from_id IN (${placeholders}) ORDER BY created_at`)
      .all(kind, ...chunk) as Array<{ from_id: string; to_id: string }>;
    for (const row of rows) {
      const arr = out.get(row.from_id);
      if (arr) arr.push(row.to_id);
      else out.set(row.from_id, [row.to_id]);
    }
  }
  return out;
}

/** Remove every edge touching a node (delete hooks: manual delete, TTL prune, orphan sweep). */
export function deleteEdgesForNode(db: Database, id: string): number {
  const res = db.run("DELETE FROM node_edges WHERE from_id = ? OR to_id = ?", [id, id]);
  return res.changes;
}
