// Per-node intent histogram parsed from metadata.intentVector. Domain-owned so
// the ranking feature extractor (domain/ranking/features.ts) never imports
// storage; storage/queries/node-intent re-exports both for its own users.
export interface IntentVector {
  [intent: string]: number;
}

export function parseIntentVector(metadata: unknown): IntentVector {
  let value: unknown = metadata;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = (value as { intentVector?: unknown }).intentVector;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const vector: IntentVector = {};
  for (const [intent, count] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof count === "number" && Number.isFinite(count) && count > 0) {
      vector[intent] = count;
    }
  }
  return vector;
}
