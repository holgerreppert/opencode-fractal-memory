import { Database } from "bun:sqlite";
import type { MemoryScope } from "../types";
import { addEdge } from "./node-edges";

export async function queryStoreLinks(
  db: Database,
  sourceId: string,
  content: string,
  getNodeByLabel: (db: Database, scope: MemoryScope, label: string) => Promise<{ id: string } | null>
): Promise<void> {
  const { extractLinks } = await import("../utils");
  const links = extractLinks(content);
  
  db.run("DELETE FROM memory_links WHERE source_id = ?", [sourceId]);
  // R4 dual-write: kind='references' edges are content-derived exactly like the
  // table rows — replace them in lockstep (a removed link must not leave an edge).
  db.run("DELETE FROM node_edges WHERE from_id = ? AND kind = 'references'", [sourceId]);

  for (const label of links) {
    let targetId: string | null = null;
    try {
      const target = await getNodeByLabel(db, "global", label);
      if (!target) {
        const targetProject = await getNodeByLabel(db, "project", label);
        targetId = targetProject?.id ?? null;
      } else {
        targetId = target.id;
      }
    } catch { /* Target doesn't exist yet */ }
    
    db.run(
      "INSERT OR REPLACE INTO memory_links (source_id, target_label, target_id) VALUES (?, ?, ?)",
      [sourceId, label, targetId]
    );
    // Resolved now → edge now; pending rows get their edge from
    // queryUpdateLinksForNewNode when the labeled target is created (R1).
    if (targetId && targetId !== sourceId) {
      addEdge(db, sourceId, targetId, "references");
    }
  }
}

export function queryUpdateLinksForNewNode(
  db: Database,
  label: string,
  nodeId: string
): void {
  // R1 dual-write: collect the pending rows first, then resolve them AND mirror
  // each resolution as a kind='references' edge (from=source, to=target) so the
  // edge read path (R5) sees exactly what memory_links resolves.
  const pending = db
    .query("SELECT source_id FROM memory_links WHERE target_label = ? AND target_id IS NULL")
    .all(label) as Array<{ source_id: string }>;
  if (pending.length === 0) return;
  db.run("UPDATE memory_links SET target_id = ? WHERE target_label = ? AND target_id IS NULL", [nodeId, label]);
  for (const row of pending) {
    if (row.source_id === nodeId) continue; // node_edges CHECK(from_id <> to_id)
    addEdge(db, row.source_id, nodeId, "references");
  }
}

export function queryGetLinks(db: Database, sourceId: string): { target_label: string; target_id: string | null }[] {
  // REMOVED consumer (R5): getLinkedNodes reads node_edges kind='references'
  // now. Kept until the v44 memory_links drop so the table's readers/writers
  // leave together — see task:nm-readers-followup-2026-12-30.
  return db.query("SELECT target_label, target_id FROM memory_links WHERE source_id = ?").all(sourceId) as { target_label: string; target_id: string | null }[];
}

export function queryDeleteLinks(db: Database, sourceId: string): void {
  db.run("DELETE FROM memory_links WHERE source_id = ?", [sourceId]);
}

