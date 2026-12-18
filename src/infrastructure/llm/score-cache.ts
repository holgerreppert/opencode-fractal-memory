/**
 * Cross-encoder score cache (Dream-RSI cost discipline, 2026-12-18).
 *
 * `scorePairs` scores are deterministic for a fixed (model, query, doc-text)
 * — but the round-end replay re-scored VERBATIM-IDENTICAL pairs every round
 * (session query sets grow by ~4-6 queries per round; the revision loop and
 * the Vsel/cross-session passes re-score the same pairs within a round too).
 * During the 2026-12-17/18 CPU storms that meant ~1,700 ONNX scorings per
 * active day, the bulk of them repeats.
 *
 * This memo sits in front of the ONNX session: hits cost a Map lookup, zero
 * inference. Keyed on two 32-bit FNV-1a hashes (query + the exact 500-char
 * doc slice that gets encoded) — 64 bits of key space makes collisions
 * negligible at the cache size. LRU-evicted at MAX_ENTRIES (delete + re-insert
 * on hit keeps recency; Map iteration order supplies eviction order).
 *
 * In-memory only and process-scoped: the service process is long-lived, so
 * cross-round persistence is exactly what we get. A restart paying one cold
 * round is fine.
 */

const MAX_ENTRIES = 20_000;

/** FNV-1a 32-bit — same algorithm as the replay fold, kept local so this
 * module has no dependency on the dream-rsi layer. */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const cache = new Map<string, number>();

/** Cache key for a (query, scored-doc-text) pair. The doc text MUST be the
 * exact slice handed to the encoder (content.slice(0, 500)) or hits would
 * return scores for different text. */
export function scoreCacheKey(query: string, docText: string): string {
  return `${fnv1a(query).toString(36)}:${fnv1a(docText).toString(36)}`;
}

/** Returns the cached score, refreshing LRU recency. undefined = miss. */
export function getCachedScore(key: string): number | undefined {
  const hit = cache.get(key);
  if (hit !== undefined) {
    // Re-insert to move the entry to the tail (recency) — Map preserves
    // insertion order, so the head is always the eviction candidate.
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

export function setCachedScore(key: string, score: number): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, score);
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Test/reset hook — also used when the model could change at runtime. */
export function clearScoreCache(): void {
  cache.clear();
}

export function scoreCacheSize(): number {
  return cache.size;
}
