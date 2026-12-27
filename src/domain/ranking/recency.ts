// Half-life recency decay (24h → e^-1). Lives in domain so the ranking core
// never imports upward into storage — storage/queries/search-helpers re-exports
// it for its historical importers.
export function computeRecencyScore(lastAccessed: Date | null): number {
  // Unknown access history → neutral recency (no penalty, no boost)
  if (!lastAccessed) return 1.0;
  const hoursSinceAccess = (Date.now() - lastAccessed.getTime()) / (1000 * 60 * 60);
  return Math.exp(-hoursSinceAccess / 24);
}
