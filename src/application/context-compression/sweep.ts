// HISTORY SWEEP — makes the contexthistory TTL real (archive lifecycle,
// decided 2026-12-26). Until now NOTHING in the codebase called
// store.deleteExpiredNodes: the port + implementation existed but had zero
// production callers, so expired chain nodes stayed as zombies — invisible to
// fetch/search/list (every read path filters expires_at) yet still present,
// still cited by registry entries, still reloaded into compress blocks.
//
// Audit that motivated this (2026-12-26, read-only sqlite):
//   185/264 chain nodes expired; 6,999/8,857 registry entries (79%) pointed
//   at them; organic model fetches ≈ 0 (per-session access_count matched
//   append counts exactly — the archive is write-only). Archives earn their
//   keep as context relief AT CREATION; the backup's value dies with the
//   connection, and the connection dies at compaction / turn distance.
// Policy: TTL made real (default 7d via contextCompression.historyTtlDays)
// + registry hygiene.
//
// Order and semantics:
//   1. deleteExpiredNodes("all") purges expired rows WITH dependent rows
//      (BM25/links/temporal — the 2026-12-20 orphan-leak fix). Sticky is
//      deliberately NOT checked here: sticky only guards the importance-based
//      pruneNodes path (the compress tool), and chain nodes must stay sticky
//      so that path never touches them. getExpiredNodes excludes type=skill.
//   1b. purgeOrphanIndexRows() catches index residue from ANY past bulk
//      delete that skipped dependent cleanup (pre-2026-12-20 paths, raw
//      queryDeleteNode callers): bm25_index / bm25_doc_stats / memory_links /
//      temporal_edges rows whose node_id no longer exists. Read-only w.r.t.
//      memory_nodes. Runs after step 1 so freshly-deleted rows are already
//      gone and this only reports genuinely-legacy residue.
//   2. Registry entries are dropped only when their label no longer RESOLVES
//      (non-expired existence via getNodesByLabels) — i.e. exactly what the
//      model could no longer fetch. Existence-based rather than
//      deleted-label-set-based, so a node revived by the append path
//      (updateNode ttlDays refresh) keeps its citations. Entries without a
//      label (unknown/legacy format) are kept — never destroy what we can't
//      identify.
//   3. An empty registry is deleted: readRegistryCitation then returns null
//      via its catch path and the per-turn nudge citation disappears cleanly.
//
// Wired from composition-root startApplicationBackground: once at startup
// (the one-off cleanup of accumulated zombies) + every 24h.
import type { MemoryStore } from "../../storage/sqlite";
import type { MemoryNode } from "../../domain/ports/MemoryStore";
import type { OrphanIndexPurgeResult } from "../../domain/ports/MaintenanceStore";
import { memLog } from "../../logging";

export type SweepResult = {
  deletedNodes: number;
  orphanIndexRows: OrphanIndexPurgeResult;
  registriesScanned: number;
  prunedEntries: number;
  removedRegistries: number;
};

const REGISTRY_PREFIX = "contexthistory:index:";
// Registries are level-0 project nodes; page size for the discovery scan.
const REGISTRY_LEVEL = 0;
const LIST_PAGE = 500;

export async function runHistorySweep(store: MemoryStore): Promise<SweepResult> {
  const result: SweepResult = {
    deletedNodes: 0,
    orphanIndexRows: { bm25Index: 0, bm25DocStats: 0, memoryLinks: 0, temporalEdges: 0 },
    registriesScanned: 0,
    prunedEntries: 0,
    removedRegistries: 0,
  };

  // 1. Purge expired nodes first so registry resolution sees the final state.
  result.deletedNodes = await store.deleteExpiredNodes("all");

  // 1b. Legacy index residue (rows whose node no longer exists) — see header.
  result.orphanIndexRows = await store.purgeOrphanIndexRows();

  // 2. Discover registries. Collect-then-process: deleting registries while
  // paginating would shift offsets and skip rows.
  const registries: MemoryNode[] = [];
  for (let offset = 0; ; offset += LIST_PAGE) {
    const page = await store.listNodes("project", REGISTRY_LEVEL, LIST_PAGE, offset, false);
    for (const node of page) {
      if ((node.label ?? "").startsWith(REGISTRY_PREFIX)) registries.push(node);
    }
    if (page.length < LIST_PAGE) break;
  }

  // 3. Prune dead entries per registry; drop registries that end up empty.
  for (const registry of registries) {
    result.registriesScanned++;
    let entries: Array<Record<string, unknown>> = [];
    try {
      const parsed = JSON.parse(registry.content ?? "{}") as { entries?: Array<Record<string, unknown>> };
      entries = parsed.entries ?? [];
    } catch {
      continue; // unreadable registry — leave it for manual inspection
    }
    if (entries.length === 0) {
      await store.deleteNode(registry.id);
      result.removedRegistries++;
      continue;
    }
    const labels = [
      ...new Set(
        entries
          .map((e) => e.label)
          .filter((l): l is string => typeof l === "string" && l.length > 0),
      ),
    ];
    const alive = new Set((await store.getNodesByLabels(labels)).map((n) => n.label));
    const kept = entries.filter((e) => {
      const label = e.label;
      if (typeof label !== "string" || label.length === 0) return true; // unknown format — keep
      return alive.has(label);
    });
    const pruned = entries.length - kept.length;
    if (pruned === 0) continue;
    result.prunedEntries += pruned;
    if (kept.length === 0) {
      await store.deleteNode(registry.id);
      result.removedRegistries++;
    } else {
      await store.updateNode(registry.id, { content: JSON.stringify({ entries: kept }) });
    }
  }

  memLog("info", "context-compress", "History sweep", result);
  return result;
}
