import type { RankFeatures } from "./features";

/**
 * Feature weight resolution for the linear ranking model.
 *
 * score = Σ(w_i × feature_i)
 *
 * Defaults live here (single source of truth). All weights must be
 * non-negative; the pipeline normalizes the fused score to [0,1] afterwards.
 *
 * The `intent` weight (P4 gate of the intent usefulness-vector plan) is
 * parked at 0 (2026-12-26): the 0.05 activation regressed the SWE-ContextBench
 * cross-encoder HitRate@10 gate (clean main ce 86.9% > kw 85.9%; with the
 * weight the numbers tied 85.9% = 85.9%). Capture (intent lines, per-node
 * intentVector) stays intact; override via `ranking.featureWeights.intent`
 * (0 = gate closed, back to pre-vector behavior).
 */
export type RankWeights = RankFeatures;

export const DEFAULT_RANK_WEIGHTS: RankWeights = {
  semantic: 0.45,
  bm25: 0.22,
  quality: 0.13,
  confidence: 0.05,
  usefulness: 0.05,
  cost: 0.1,
  intent: 0,
};
