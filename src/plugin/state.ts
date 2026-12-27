import type { MemoryStore } from "../storage/sqlite";
import { memLog } from "../logging";

// NOTE: the old `export let CONTEXT_LIMIT` here was dead (no setter, no
// importer) — the context window constant lives in src/context-limit.ts.
// The five threshold `let`s + setters that used to live here were also dead:
// nothing ever READ them (injection-debug hard-coded its own copies), so the
// config keys they mirrored were write-only. The live pressure thresholds are
// adaptivePressure.warn/aggressive/criticalThreshold (application/adaptive-pressure.ts).

export async function cleanupMiddleTermCaptures(store: MemoryStore, maxAgeDays = 30): Promise<number> {
  try {
    const allNodes = await store.listNodes("all");
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    let deleted = 0;

    for (const node of allNodes) {
      if (node.type !== "note") continue;
      if (node.createdAt.getTime() > cutoff) continue;
      if (!node.metadata || typeof node.metadata !== "object") continue;
      const meta = node.metadata as Record<string, unknown>;
      if (meta.customType !== "middle-term") continue;

      await store.deleteNode(node.id);
      deleted++;
    }

    if (deleted > 0) {
      memLog("info", "middle-term", `Cleaned up ${deleted} old middle-term captures (>${maxAgeDays}d)`);
    }
    return deleted;
  } catch (err) {
    memLog("warn", "middle-term", "Cleanup failed", { error: String(err) });
    return 0;
  }
}
