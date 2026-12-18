/**
 * Dream-RSI Replay Evaluator
 *
 * At session.idle, replays the session's memory queries with alternative
 * retrieval strategies (keyword, cross-encoder, different intents) and
 * scores each strategy against the actual outcomes (which injected nodes
 * were later rated useful). This is the core Dream-RSI insight: using
 * accumulated discovery history as a replay simulator to cheaply evaluate
 * alternative policies without re-running the real agent.
 *
 * Reference: Dream-RSI (arXiv 2609.14858) — Section 3
 */

import type { MemoryStore } from "../../storage/sqlite";
import { searchNodes } from "../search";
import { memLog } from "../../logging";

export interface ReplayStrategy {
  id: string;
  label: string;
  rerankMode?: "keyword" | "cross-encoder";
  intent?: "read" | "edit" | "debug" | "discovery";
  pipeline?: "hybrid" | "drilldown";
}

export interface ReplayQuery {
  queryText: string;
  originalStrategy: string;
  injectedNodeIds: string[];
  feedbackScore: number;
}

export interface StrategyScore {
  strategyId: string;
  strategyLabel: string;
  avgScore: number;
  qualityScore: number;
  costPenalty: number;
  parallelismBonus: number;
  queriesTested: number;
  totalOverlap: number;
  details: Array<{
    query: string;
    score: number;
    overlapCount: number;
    retrievedCount: number;
  }>;
}

export interface ReplayResult {
  bestStrategyId: string;
  strategies: StrategyScore[];
  queriesReplayed: number;
  sessionsReplayed: number;
  revision?: number;
  previousScore?: number;
  /** How the revision loop ended: completed maxRevisions, converged on a
   *  score, or reverted because a revision scored below the previous one. */
  outcome?: "completed" | "converged" | "reverted";
  /** Delta trigger: set when the round was skipped because no scoring input
   *  (queries, injected ids, feedback, outcomes) changed since the last
   *  replay — the signature was already persisted with that round. */
  skipped?: "no-new-data";
  /** Order-independent signature of the scoring inputs, persisted with the
   *  winning strategy so the next round can cheaply detect "nothing new". */
  dataSignature?: string;
  /** Win-set archive (HarnessKG): strategies that were the UNIQUE per-query
   * best on ≥1 query this round (held-out Vsel data when the F0/Vsel split
   * is active). Persisted so the next round's candidate pool never prunes
   * them — a mediocre-average specialist that owns a query type survives. */
  winSet?: Array<{ strategyId: string; uniqueWins: number }>;
}

export interface ReplayConfig {
  maxRevisions: number;
  costWeight: number;
  parallelismWeight: number;
  /** Shrinkage pseudo-count n0 (HarnessKG Eq. 3): quality means are pulled
   * toward the population mean with strength n0 — a strategy with 1 lucky
   * query can't dethrone one proven on 12. 0 disables shrinkage. */
  shrinkageN0: number;
  /** F0/Vsel leakage split (HarnessKG): fold session queries into F0
   * (rank/search guidance) and Vsel (held-out final selection + the
   * reported score). false = rank and report on everything (pre-split). */
  holdoutSplit: boolean;
  /** Per-round query budget (dreamRsi.replayQueries): hard cap on the
   * hygienic session query set after receipt-filtering + dedupe. */
  maxQueries: number;
}

const DEFAULT_STRATEGIES: ReplayStrategy[] = [
  { id: "drilldown", label: "drilldown baseline (injection pipeline)", pipeline: "drilldown" },
  { id: "keyword", label: "keyword rerank", rerankMode: "keyword" },
  { id: "cross-encoder", label: "cross-encoder rerank", rerankMode: "cross-encoder" },
  { id: "intent-debug", label: "cross-encoder + debug intent", rerankMode: "cross-encoder", intent: "debug" },
  { id: "intent-read", label: "cross-encoder + read intent", rerankMode: "cross-encoder", intent: "read" },
  { id: "intent-edit", label: "cross-encoder + edit intent", rerankMode: "cross-encoder", intent: "edit" },
];

const DEFAULT_REPLAY_CONFIG: ReplayConfig = {
  maxRevisions: 2,
  costWeight: 0.1,
  parallelismWeight: 0.05,
  shrinkageN0: 8,
  holdoutSplit: true,
  maxQueries: 200,
};

/**
 * Query hygiene (cost discipline 2026-12-18): the replay query set had been
 * polluted with machine-generated receipts scored as if they were user
 * information needs — `▣ archivecontext …` digests, `📦 Archived …` footers,
 * `# Also in code graph:` hints, `[memory-plugin:…]` markers and pasted
 * `<conversation-checkpoint>` dumps all showed up as "queries" in the CPU
 * storm logs. They inflate every strategy's overlap about equally (pure
 * noise) and burn ONNX budget on junk.
 */
export function isReplayableQuery(text: string): boolean {
  const t = text.trimStart();
  return !(
    t.startsWith("▣")
    || t.startsWith("📦")
    || t.startsWith("# Also in code graph")
    || t.startsWith("[memory-plugin:")
    || t.startsWith("<conversation-checkpoint>")
  );
}

/** Receipt-filter, dedupe by exact queryText (metrics arrive timestamp-DESC,
 *  so the first occurrence is the most recent injection of that query), and
 *  cap at the per-round budget. Preserves original order. */
export function hygieneAndBudget<T extends { queryText: string }>(queries: T[], maxQueries: number): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const q of queries) {
    if (!isReplayableQuery(q.queryText)) continue;
    if (seen.has(q.queryText)) continue;
    seen.add(q.queryText);
    out.push(q);
    if (out.length >= maxQueries) break;
  }
  return out;
}

/** The scoring inputs evaluateStrategy actually reads from a query. */
interface SignatureQuery {
  queryText: string;
  originalStrategy: string;
  injectedNodeIds: string[];
  feedbackScore: number;
}

/**
 * Delta trigger (cost discipline 2026-12-18): an order-dependent FNV-1a
 * signature over the EXACT scoring inputs — the hygienic session queries
 * plus the cross-session queries (ids, strategy, feedback each). Identical
 * inputs produce identical scores, so a round whose signature matches the
 * persisted one is skipped entirely instead of re-paying hundreds of ONNX
 * scorings to re-learn yesterday's conclusion. New rows, new votes, new
 * outcomes, or new injected ids all change the signature.
 */
export function computeDataSignature(
  queries: SignatureQuery[],
  otherSessions: Map<string, SignatureQuery[]>,
): string {
  const parts: string[] = [];
  for (const q of queries) {
    parts.push(`${q.queryText} ${q.originalStrategy} ${q.injectedNodeIds.join(",")} ${q.feedbackScore}`);
  }
  for (const [sid, qs] of otherSessions) {
    for (const q of qs) {
      parts.push(`${sid} ${q.queryText} ${q.originalStrategy} ${q.injectedNodeIds.join(",")} ${q.feedbackScore}`);
    }
  }
  return foldHash(parts.join("␞")).toString(36);
}

/** How many F0-ranked candidates the held-out Vsel score picks among.
 * 2 = F0 proposes its top-2, Vsel disposes — a lucky F0 #1 can be
 * overturned, but Vsel noise can't shop the whole candidate pool. */
const SELECTION_TOP_K = 2;

/**
 * Shrunk mean (HarnessKG Eq. 3): (sum + n0·μ̄) / (n + n0).
 * Pulls a mean computed from n samples toward the population mean μ̄ with
 * pseudo-count n0. With n=0 it returns μ̄ (no data → population prior); with
 * n0=0 it is the raw mean. On equal n it is an affine map of the raw mean,
 * so ordering among candidates scored on the same items is preserved — it
 * only changes ordering across DIFFERENT n (the winner's-curse fix).
 */
export function shrunkMean(sum: number, n: number, muBar: number, n0: number): number {
  if (n0 <= 0) return n > 0 ? sum / n : muBar;
  return (sum + n0 * muBar) / (n + n0);
}

/** FNV-1a 32-bit — deterministic and stable across rounds, so a given query
 * text always lands in the same fold even as new metrics arrive (required
 * for cross-round score comparability: previousScore / scoreHistory). */
function foldHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * F0/Vsel leakage split (HarnessKG): deterministically fold the query set
 * into F0 (search guidance) and Vsel (held-out selection). Inactive unless
 * BOTH folds reach minFold queries — tiny sessions keep the pre-split
 * rank-and-report-on-everything behavior (no data sacrificed, no test of
 * the split possible on 1-3 queries).
 */
export function splitF0Vsel<T extends { queryText: string }>(
  queries: T[],
  minFold = 2,
): { f0: T[]; vsel: T[]; active: boolean } {
  const f0: T[] = [];
  const vsel: T[] = [];
  for (const q of queries) {
    if (foldHash(q.queryText) & 1) vsel.push(q);
    else f0.push(q);
  }
  const active = f0.length >= minFold && vsel.length >= minFold;
  return active ? { f0, vsel, active } : { f0: queries, vsel: [], active: false };
}

/**
 * Shrinkage (HarnessKG Eq. 3) applied to whichever score set is REPORTED:
 * pull each quality mean toward the candidate-population mean with n0 = 8
 * BEFORE ranking/selection. Equal n across candidates → affine map →
 * ordering preserved; absolute scores are calibrated instead of raw means.
 */
function applyShrinkage(scores: StrategyScore[], config: ReplayConfig): void {
  if (config.shrinkageN0 <= 0 || scores.length === 0) return;
  const muBar = scores.reduce((s, x) => s + x.qualityScore, 0) / scores.length;
  for (const s of scores) {
    const rawQ = s.qualityScore;
    const shrunkQ = shrunkMean(rawQ * s.queriesTested, s.queriesTested, muBar, config.shrinkageN0);
    s.qualityScore = shrunkQ;
    // avg = quality·(1 − costWeight·costPenalty) + parallelismWeight·bonus
    // → shift avgScore by the quality delta scaled through the cost gate.
    s.avgScore += (shrunkQ - rawQ) * (1 - config.costWeight * s.costPenalty);
  }
}

function estimateCostPenalty(strategy: ReplayStrategy, queryCount: number): number {
  if (!strategy.rerankMode || strategy.rerankMode === "keyword") return 0;
  return Math.min(queryCount / 50, 1.0);
}

/**
 * Win-set archive (HarnessKG): the set of strategies that are the UNIQUE
 * per-query best — a candidate earns its place by uniquely topping ≥1
 * query, regardless of its overall average. Ties top nothing (a shared win
 * is not unique), so the set stays small and non-redundant: an archive of
 * specialists that covers query types the generalist winner does not.
 *
 * Uses the `details` per-query scores of each StrategyScore (already
 * shrunk/calibrated by the caller when shrinkage applies).
 */
export function computeWinSet(scores: StrategyScore[]): Set<string> {
  const winSet = new Set<string>();
  if (scores.length === 0) return winSet;
  const nQueries = Math.max(...scores.map(s => s.details.length));
  for (let q = 0; q < nQueries; q++) {
    let bestIdx = -1;
    let bestScore = -Infinity;
    let tie = false;
    for (let i = 0; i < scores.length; i++) {
      const d = scores[i]!.details[q];
      if (!d) continue;
      if (d.score > bestScore) {
        bestScore = d.score;
        bestIdx = i;
        tie = false;
      } else if (d.score === bestScore) {
        tie = true;
      }
    }
    if (!tie && bestIdx >= 0) winSet.add(scores[bestIdx]!.strategyId);
  }
  return winSet;
}

function estimateParallelismBonus(strategy: ReplayStrategy): number {
  if (!strategy.intent) return 0;
  return 0.15;
}

function computeFeedbackScore(metric: {
  injectionUpvotes?: number;
  injectionDownvotes?: number;
  effectivenessScore?: number | null;
  taskOutcome?: string | null;
}): number {
  const upvotes = metric.injectionUpvotes ?? 0;
  const downvotes = metric.injectionDownvotes ?? 0;
  const effectiveness = metric.effectivenessScore ?? 0;
  // Outcome grounding: a stamped session outcome shifts the score even when
  // nobody voted — failed sessions dampen, successful ones lift. Half weight
  // so explicit votes still dominate.
  const outcomeTerm = metric.taskOutcome === "success" ? 0.25
    : metric.taskOutcome === "failed" ? -0.25
    : 0;
  return (upvotes - downvotes) * 0.5 + effectiveness * 0.5 + outcomeTerm;
}

/**
 * A strategy PRODUCED a row when the row's originalStrategy matches its id
 * or its rerankMode family (cross-encoder rows also credit intent-* siblings).
 */
function producedByStrategy(strategy: ReplayStrategy, originalStrategy: string): boolean {
  return strategy.id === originalStrategy
    || (strategy.rerankMode !== undefined && strategy.rerankMode === originalStrategy);
}

/**
 * Feedback is only discriminating if it is attributed to the strategy that
 * PRODUCED the row: positive feedback lifts the producing pipeline to 1.0
 * (others cap at 0.8 via overlap), negative feedback caps the producer at
 * 0.6 so an overlapping challenger can dethrone it. Rows with no feedback
 * stay a pure overlap contest (0.2 floor for everyone).
 */
function feedbackTermFor(strategy: ReplayStrategy, query: ReplayQuery): number {
  const producer = producedByStrategy(strategy, query.originalStrategy);
  if (query.feedbackScore > 0) return producer ? 0.4 : 0.2;
  if (query.feedbackScore < 0) return producer ? 0.0 : 0.2;
  return 0.2;
}

/**
 * Gap C: Dynamic strategy set selection based on score history.
 * If converging, test fewer strategies (exploit). If diverging, test all (explore).
 * The win-set archive (HarnessKG): strategies that were the UNIQUE per-query
 * best on ≥1 query in the archived winSet are never pruned — pruning them
 * would lose the candidate that owns a query type nobody else handles.
 */
export function selectStrategies(
  scoreHistory: number[],
  winSet?: Array<{ strategyId: string; uniqueWins: number }> | null,
): ReplayStrategy[] {
  const archived = new Set(
    (winSet ?? []).filter(w => w.uniqueWins > 0).map(w => w.strategyId),
  );
  const keep = (s: ReplayStrategy) => archived.has(s.id);
  if (scoreHistory.length < 2) return [...DEFAULT_STRATEGIES];
  const max = Math.max(...scoreHistory);
  const min = Math.min(...scoreHistory);
  if (max - min > 0.3) return [...DEFAULT_STRATEGIES];
  if (max - min <= 0.1) {
    const core = DEFAULT_STRATEGIES.filter(s => ["drilldown", "keyword", "cross-encoder", "intent-debug"].includes(s.id));
    return [...DEFAULT_STRATEGIES.filter(keep), ...core.filter(s => !keep(s))];
  }
  return [...DEFAULT_STRATEGIES];
}

/**
 * Gap B: Beta adaptation across recursive rounds.
 * If scores improving, keep β. If plateaued, increase costWeight. If declining, decrease.
 */
export async function adaptBeta(store: MemoryStore, currentConfig: ReplayConfig): Promise<{ config: ReplayConfig; adaptation?: BetaAdaptation }> {
  try {
    const node = await store.getNodeByLabel("project", "dream-rsi:active-strategy");
    const meta = (node.metadata as Record<string, unknown> | null) ?? {};
    const history = (meta.scoreHistory as number[]) ?? [];
    if (history.length < 2) return { config: currentConfig };
    const last = history[history.length - 1]!;
    const prev = history[history.length - 2]!;
    const delta = last - prev;
    let { costWeight, parallelismWeight } = currentConfig;
    let adaptation: BetaAdaptation | undefined;
    if (Math.abs(delta) < 0.01) {
      const old = costWeight;
      costWeight = Math.min(0.3, costWeight + 0.02);
      adaptation = { timestamp: Date.now(), field: "costWeight", oldValue: old, newValue: costWeight, reason: "plateau" };
    } else if (delta < 0) {
      const old = costWeight;
      costWeight = Math.max(0.01, costWeight - 0.01);
      adaptation = { timestamp: Date.now(), field: "costWeight", oldValue: old, newValue: costWeight, reason: "decline" };
    }
    parallelismWeight = Math.min(0.15, Math.max(0, parallelismWeight));
    const result: { config: ReplayConfig; adaptation?: BetaAdaptation } = { config: { ...currentConfig, costWeight, parallelismWeight } };
    if (adaptation) result.adaptation = adaptation;
    return result;
  } catch {
    return { config: currentConfig };
  }
}

async function evaluateStrategy(
  store: MemoryStore,
  embed: (text: string) => Promise<number[]>,
  strategy: ReplayStrategy,
  queries: ReplayQuery[],
  config: ReplayConfig = DEFAULT_REPLAY_CONFIG,
): Promise<StrategyScore> {
  let totalScore = 0;
  let totalOverlap = 0;
  const details: StrategyScore["details"] = [];

  for (const query of queries) {
    try {
      let retrievedIds: string[];
      if (strategy.pipeline === "drilldown") {
        const drilldown = await store.drilldownQuery(query.queryText, 5, store.projectName);
        retrievedIds = drilldown.map(r => r.node.id);
      } else {
        const results = await searchNodes(store, embed, query.queryText, {
          limit: 10,
          rerank: true,
          rerankMode: strategy.rerankMode,
          intent: strategy.intent,
          projectName: store.projectName,
          source: "dream-rsi-replay",
        });
        retrievedIds = results.map(r => r.node.id);
      }
      const originalIds = new Set(query.injectedNodeIds);
      const overlapCount = retrievedIds.filter(id => originalIds.has(id)).length;
      const overlapRatio = query.injectedNodeIds.length > 0
        ? overlapCount / query.injectedNodeIds.length
        : 0;

      // Self-row agreement: a strategy reproducing what IT injected is
      // tautological (overlap → 1.0 by construction), which would freeze the
      // loop. Revoke that credit proportionally to negative outcome
      // (g = clamp01(1 + min(fb, 0))): neutral/positive keeps incumbency,
      // a downvoted producer's agreement slides toward 0 so an overlapping
      // challenger can take the seat. Non-producers always keep real overlap
      // (their agreement is a genuine counterfactual).
      const agreement = producedByStrategy(strategy, query.originalStrategy)
        ? Math.max(0, 1 + Math.min(query.feedbackScore, 0))
        : overlapRatio;

      const queryScore = agreement * 0.6 + feedbackTermFor(strategy, query);
      totalScore += queryScore;
      totalOverlap += overlapCount;

      details.push({
        query: query.queryText.slice(0, 60),
        score: queryScore,
        overlapCount,
        retrievedCount: retrievedIds.length,
      });
    } catch {
      details.push({
        query: query.queryText.slice(0, 60),
        score: 0,
        overlapCount: 0,
        retrievedCount: 0,
      });
    }
  }

  const qualityScore = queries.length > 0 ? totalScore / queries.length : 0;
  const costPenalty = estimateCostPenalty(strategy, queries.length);
  const parallelismBonus = estimateParallelismBonus(strategy);

  const avgScore = qualityScore
    * (1 - config.costWeight * costPenalty)
    + config.parallelismWeight * parallelismBonus;

  return {
    strategyId: strategy.id,
    strategyLabel: strategy.label,
    avgScore,
    qualityScore,
    costPenalty,
    parallelismBonus,
    queriesTested: queries.length,
    totalOverlap,
    details,
  };
}

/**
 * Replay all memory-search queries from a session against alternative
 * retrieval strategies. Returns the best-performing strategy.
 *
 * This is the "dreaming" phase of Dream-RSI: cheaply evaluating many
 * candidate policies against historical outcomes without re-running
 * the real agent.
 */
export async function replaySessionQueries(
  store: MemoryStore,
  embed: (text: string) => Promise<number[]>,
  sessionId: string,
  replayConfig?: Partial<ReplayConfig>,
): Promise<ReplayResult> {
  const cfg = { ...DEFAULT_REPLAY_CONFIG, ...replayConfig };
  const allMetrics = await store.getInjectionMetrics(200);

  const sessionMetrics = allMetrics.filter(m => m.sessionId === sessionId);
  const otherSessionMetrics = allMetrics.filter(m => m.sessionId !== sessionId);

  const queries: ReplayQuery[] = hygieneAndBudget(sessionMetrics
    .filter(m => m.queryText && m.queryText.length > 2 && (m.postRerankIds?.length ?? 0) > 0)
    .map(m => ({
      queryText: m.queryText!,
      originalStrategy: m.rerankStrategy ?? "unknown",
      injectedNodeIds: m.postRerankIds ?? [],
      feedbackScore: computeFeedbackScore(m),
    })), cfg.maxQueries);

  const otherSessions = new Map<string, ReplayQuery[]>();
  for (const m of otherSessionMetrics) {
    if (!m.queryText || m.queryText.length <= 2) continue;
    if (!m.postRerankIds || m.postRerankIds.length === 0) continue;
    const arr = otherSessions.get(m.sessionId) ?? [];
    arr.push({
      queryText: m.queryText!,
      originalStrategy: m.rerankStrategy ?? "unknown",
      injectedNodeIds: m.postRerankIds ?? [],
      feedbackScore: computeFeedbackScore(m),
    });
    otherSessions.set(m.sessionId, arr);
  }
  // Cross-session pool gets the same hygiene (it's scored by the same
  // strategies — receipts are junk there too) but keeps its own cap below.
  for (const [sid, arr] of otherSessions) {
    otherSessions.set(sid, hygieneAndBudget(arr, cfg.maxQueries));
  }

  const uniqueSessionIds = new Set(allMetrics.map(m => m.sessionId));

  if (queries.length === 0) {
    return { bestStrategyId: "keyword", strategies: [], queriesReplayed: 0, sessionsReplayed: uniqueSessionIds.size };
  }

  let previousScore: number | undefined;
  let scoreHistory: number[] = [];
  let previousWinSet: string[] = [];
  let previousSignature: string | undefined;
  try {
    const existing = await store.getNodeByLabel("project", "dream-rsi:active-strategy");
    const meta = (existing.metadata as Record<string, unknown> | null) ?? {};
    previousScore = meta.score as number | undefined;
    scoreHistory = (meta.scoreHistory as number[]) ?? [];
    previousSignature = typeof meta.dataSignature === "string" ? meta.dataSignature : undefined;
    // Win-set archive from the previous round (persistBestStrategy writes it
    // as string[] of strategy ids; older nodes may lack it entirely).
    const archived = meta.winSet;
    if (Array.isArray(archived)) {
      previousWinSet = archived.filter((x): x is string => typeof x === "string");
    }
  } catch {
    /* no previous strategy */
  }

  // Delta trigger: identical scoring inputs ⇒ identical scores. Skip the
  // whole round (strategy pool, F0/Vsel, revisions, ONNX) when nothing new
  // arrived since the round that produced the persisted signature.
  const dataSignature = computeDataSignature(queries, otherSessions);
  if (previousSignature !== undefined && previousSignature === dataSignature) {
    memLog("info", "dream-rsi", "Replay skipped — no new data since last round", {
      signature: dataSignature,
      queries: queries.length,
    });
    return {
      bestStrategyId: "keyword",
      strategies: [],
      queriesReplayed: queries.length,
      sessionsReplayed: uniqueSessionIds.size,
      skipped: "no-new-data",
      dataSignature,
    };
  }

  const scoreHistoryForStrategy = selectStrategies(
    scoreHistory,
    previousWinSet.map(strategyId => ({ strategyId, uniqueWins: 1 })),
  );

  // F0/Vsel split (HarnessKG): deterministic FNV-1a fold of the session
  // queries. F0 = search guidance (ranking + cross-session averaging);
  // Vsel = held-out final selection + reported score, so the persisted
  // winner number is an honest held-out estimate instead of a max over the
  // ranking data (the winner's curse the shrinkage mean alone can't fix).
  // Inactive on small sessions / holdoutSplit:false → identical to the
  // pre-split behavior (rankQueries = everything, winner = F0 #1).
  const folds = cfg.holdoutSplit ? splitF0Vsel(queries) : { f0: queries, vsel: [], active: false };
  const rankQueries = folds.f0;

  let bestResult: ReplayResult = { bestStrategyId: "keyword", strategies: [], queriesReplayed: queries.length, sessionsReplayed: uniqueSessionIds.size, revision: 0 };

  for (let revision = 0; revision <= cfg.maxRevisions; revision++) {
    const scores: StrategyScore[] = [];
    for (const strategy of scoreHistoryForStrategy) {
      const strategyScore = await evaluateStrategy(store, embed, strategy, rankQueries, cfg);
      scores.push(strategyScore);
    }

    if (otherSessions.size > 0) {
      const otherQueries = [...otherSessions.values()].flat().slice(0, 50);
      for (const score of scores) {
        const strategy = scoreHistoryForStrategy.find(s => s.id === score.strategyId);
        if (!strategy) continue;
        const crossScore = await evaluateStrategy(store, embed, strategy, otherQueries, cfg);
        score.avgScore = (score.avgScore + crossScore.avgScore) / 2;
        score.qualityScore = (score.qualityScore + crossScore.qualityScore) / 2;
      }
    }

    // F0 rank = search guidance (shrinkage is order-invariant at equal n,
    // so it is applied only to the set that gets reported, below).
    scores.sort((a, b) => b.avgScore - a.avgScore);
    const f0RankIds = scores.map(s => s.strategyId);

    let winnerId: string;
    if (folds.active) {
      // Held-out pass: every candidate re-scored on Vsel; the reported
      // values become the (shrunk) held-out ones — small folds need Eq. 3
      // most. Array order stays F0 rank (the search's proposal order).
      const vSel = new Map<string, StrategyScore>();
      for (const strategy of scoreHistoryForStrategy) {
        vSel.set(strategy.id, await evaluateStrategy(store, embed, strategy, folds.vsel, cfg));
      }
      applyShrinkage([...vSel.values()], cfg);
      const reported = f0RankIds.map(id => vSel.get(id)!);
      scores.length = 0;
      scores.push(...reported);
      // F0 proposes its top-K, Vsel disposes: the winner is the best
      // held-out score among the F0 top-K — a lucky F0 #1 can be
      // overturned, but Vsel noise can't shop the whole candidate pool.
      const topK = reported.slice(0, SELECTION_TOP_K);
      winnerId = topK.reduce((a, b) => (b.avgScore > a.avgScore ? b : a)).strategyId;
    } else {
      applyShrinkage(scores, cfg);
      winnerId = scores[0]!.strategyId;
    }

    // The winner's (reported) score — may differ from scores[0] in split
    // mode; the revert/converge check must compare against the persisted
    // winner score from the previous round, not the F0 rank leader.
    const winnerScore = scores.find(s => s.strategyId === winnerId)!.avgScore;

    // Win-set archive (HarnessKG): per-query unique winners from the final
    // (held-out) scores — the set of candidates that uniquely top ≥1 query,
    // independent of the overall mean ranking.
    const winSetIds = [...computeWinSet(scores)];
    const winSet = winSetIds.map(strategyId => ({
      strategyId,
      uniqueWins: scores.find(s => s.strategyId === strategyId)?.details
        .filter(d => d.score > 0).length ?? 1,
    }));

    const candidate: ReplayResult = {
      bestStrategyId: winnerId,
      strategies: scores,
      queriesReplayed: queries.length,
      sessionsReplayed: uniqueSessionIds.size,
      revision,
      outcome: "completed",
      dataSignature,
      ...(previousScore !== undefined ? { previousScore } : {}),
      ...(winSet.length > 0 ? { winSet } : {}),
    };

    if (revision === 0) {
      bestResult = candidate;
    } else {
      const bestScore = winnerScore;
      if (previousScore !== undefined && bestScore < previousScore) {
        memLog("info", "dream-rsi", `Revision ${revision}: score ${bestScore.toFixed(3)} < previous ${previousScore.toFixed(3)}, reverting`);
        bestResult = { ...bestResult, revision: revision - 1, outcome: "reverted" };
        break;
      }
      bestResult = candidate;
      if (bestScore === previousScore) {
        memLog("info", "dream-rsi", `Revision ${revision}: score converged at ${bestScore.toFixed(3)}`);
        bestResult = { ...bestResult, outcome: "converged" };
        break;
      }
      previousScore = bestScore;
    }
  }

  return bestResult;
}

/**
 * Persist the winning strategy to a memory node so the next session
 * can read it. This closes the recursive loop: the best strategy
 * from replay is applied to the next session's retrieval.
 */
export async function persistBestStrategy(
  store: MemoryStore,
  result: ReplayResult,
  betaAdaptation?: BetaAdaptation,
  options?: { switchMargin?: number; winSet?: boolean },
): Promise<void> {
  if (result.queriesReplayed === 0 || result.strategies.length === 0) return;

  // Win-set archive (HarnessKG): a candidate that uniquely tops ≥1 query
  // earns its seat no matter how its overall average ranks — an archive of
  // specialists alongside the overall winner, so niche capability isn't
  // overwritten when a generalist takes the seat. Off when the caller passes
  // winSet:false or no candidate holds a unique query win.
  const uniqueWins = options?.winSet !== false ? computeWinSet(result.strategies) : new Set<string>();
  const winSetIds = [...uniqueWins];
  const winSetLabels = winSetIds
    .map(id => result.strategies.find(s => s.strategyId === id)?.strategyLabel ?? id);

  const existing = await store.getNodeByLabel("project", "dream-rsi:active-strategy").catch(() => null);
  const existingMeta = (existing?.metadata as Record<string, unknown> | null) ?? {};
  const prevHistory = (existingMeta.scoreHistory as number[] | undefined) ?? [];
  const previousStrategyId = existingMeta.strategyId as string | undefined;
  const previousScore = existingMeta.score as number | undefined;

  let winning = result.strategies.find(s => s.strategyId === result.bestStrategyId);
  if (!winning) return;

  // Hysteresis: hold the incumbent seat unless a challenger beats it this
  // round by at least switchMargin (compared on the SAME query set). Ties and
  // near-ties keep the current strategy — prevents churn from score noise.
  // If the incumbent was not evaluated this round (selectStrategies subset),
  // there is no fair comparison, so the winner takes the seat.
  const margin = options?.switchMargin ?? 0.05;
  if (previousStrategyId !== undefined && previousStrategyId !== winning.strategyId) {
    const incumbentNow = result.strategies.find(s => s.strategyId === previousStrategyId);
    if (incumbentNow && winning.avgScore < incumbentNow.avgScore + margin) {
      winning = incumbentNow;
    }
  }

  const content = [
    `## Dream-RSI Active Strategy`,
    ``,
    `**Strategy:** ${winning.strategyLabel} (${winning.strategyId})`,
    `**Score:** ${winning.avgScore.toFixed(3)} (quality=${winning.qualityScore.toFixed(3)}, cost=${winning.costPenalty.toFixed(2)}, parallelism=${winning.parallelismBonus.toFixed(2)})`,
    `**Queries tested:** ${winning.queriesTested}`,
    `**Total overlap:** ${winning.totalOverlap}`,
    `**Revisions:** ${result.revision ?? 0}/${DEFAULT_REPLAY_CONFIG.maxRevisions}`,
    `**Updated:** ${new Date().toISOString()}`,
    ``,
    `### All Strategies`,
    ...result.strategies.map(s =>
      `- ${s.strategyLabel}: score=${s.avgScore.toFixed(3)} quality=${s.qualityScore.toFixed(3)} overlap=${s.totalOverlap}${s.strategyId === winning.strategyId ? " ★" : ""}${uniqueWins.has(s.strategyId) ? " ◆" : ""}`
    ),
    ``,
    `**Win set:** ${winSetLabels.length > 0 ? winSetLabels.join(", ") : "none (no unique per-query winners)"}`,
  ].join("\n");

  const scoreHistory = [...prevHistory, winning.avgScore].slice(-5);

  if (existing) {
    await store.updateNode(existing.id, {
      content,
      confidence: Math.min(existing.confidence + 0.1, 1.0),
      metadata: {
        strategyId: winning.strategyId,
        score: winning.avgScore,
        scoreHistory,
        winSet: winSetIds,
        ...(result.dataSignature !== undefined ? { dataSignature: result.dataSignature } : {}),
        queriesReplayed: result.queriesReplayed,
        sessionsReplayed: result.sessionsReplayed,
        updatedAt: Date.now(),
      },
    });
  } else {
    await store.createNode({
      scope: "project",
      label: "dream-rsi:active-strategy",
      content,
      level: 0,
      importance: 0.7,
      type: "fact",
      source: "auto_extract",
      tags: ["dream-rsi", "strategy", `strategy:${winning.strategyId}`],
      metadata: {
        strategyId: winning.strategyId,
        score: winning.avgScore,
        scoreHistory: [winning.avgScore],
        winSet: winSetIds,
        ...(result.dataSignature !== undefined ? { dataSignature: result.dataSignature } : {}),
        queriesReplayed: result.queriesReplayed,
        sessionsReplayed: result.sessionsReplayed,
        updatedAt: Date.now(),
      },
    });
  }

  // History/trend must reflect the seat that was actually persisted (the
  // effective winner after a hold), not the raw round winner.
  await recordHistoryOnPersist(store, previousStrategyId, previousScore, { ...result, bestStrategyId: winning.strategyId }, betaAdaptation);
}

/**
 * Read the active strategy from the memory node. Returns the rerank mode
 * to use, or undefined if no strategy has been learned yet.
 */
export async function getActiveRerankMode(
  store: MemoryStore,
): Promise<"keyword" | "cross-encoder" | undefined> {
  try {
    const node = await store.getNodeByLabel("project", "dream-rsi:active-strategy");
    const strategyId = (node.metadata as Record<string, unknown> | null)?.strategyId as string | undefined;
    if (!strategyId) return undefined;

    if (strategyId === "cross-encoder" || strategyId === "intent-debug" || strategyId === "intent-read" || strategyId === "intent-edit") {
      return "cross-encoder";
    }
    if (strategyId === "keyword") {
      return "keyword";
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function formatReplayResult(result: ReplayResult): string {
  if (result.skipped === "no-new-data") {
    return `Dream-RSI Replay skipped: no new queries, feedback or outcomes since the last round (${result.queriesReplayed} known queries unchanged).`;
  }
  if (result.queriesReplayed === 0) {
    return "No queries to replay — no injection metrics for this session.";
  }

  const lines: string[] = [
    `Dream-RSI Replay: ${result.queriesReplayed} queries from ${result.sessionsReplayed} session(s) evaluated across ${result.strategies.length} strategies`,
    result.revision !== undefined ? `Revisions: ${result.revision}/${DEFAULT_REPLAY_CONFIG.maxRevisions}` : "",
    result.previousScore !== undefined ? `Previous score: ${result.previousScore.toFixed(3)}` : "",
    "",
  ];

  for (const s of result.strategies) {
    const marker = s.strategyId === result.bestStrategyId ? " ★ BEST" : "";
    const costTag = s.costPenalty > 0 ? ` cost=${s.costPenalty.toFixed(2)}` : "";
    const bonusTag = s.parallelismBonus > 0 ? ` +${s.parallelismBonus.toFixed(2)}` : "";
    lines.push(
      `  ${s.strategyLabel}: score=${s.avgScore.toFixed(3)} quality=${s.qualityScore.toFixed(3)}${costTag}${bonusTag} overlap=${s.totalOverlap}${marker}`,
    );
  }

  if (result.winSet && result.winSet.length > 0) {
    lines.push("");
    lines.push(`Win-set (unique per-query winners): ${result.winSet.map(w => w.strategyId).join(", ")}`);
  }

  lines.push("");
  lines.push(`Recommendation: use "${result.bestStrategyId}" for next session`);

  return lines.join("\n");
}

export interface StrategySwitch {
  timestamp: number;
  from: string;
  to: string;
  scoreBefore: number | undefined;
  scoreAfter: number;
}

export interface QualityTrendPoint {
  timestamp: number;
  strategyId: string;
  score: number;
  queriesReplayed: number;
  sessionsReplayed: number;
}

export interface BetaAdaptation {
  timestamp: number;
  field: string;
  oldValue: number;
  newValue: number;
  reason: string;
}

/** Per-strategy breakdown of one replay run — StrategyScore without the
 *  per-query `details` array (which would bloat history metadata). */
export type StrategyBreakdown = Omit<StrategyScore, "details">;

/** One entry in the Dream-RSI activity feed: a replay run (with full
 *  per-strategy breakdown + revision outcome) or a node sweep. */
export interface RunEvent {
  timestamp: number;
  kind: "replay" | "sweep";
  // replay-only fields
  outcome?: "completed" | "converged" | "reverted";
  bestStrategyId?: string;
  score?: number;
  previousScore?: number;
  revision?: number;
  queriesReplayed?: number;
  sessionsReplayed?: number;
  strategies?: StrategyBreakdown[];
  // sweep-only fields
  promoted?: number;
  demoted?: number;
  superseded?: number;
}

const HISTORY_NODE_LABEL = "dream-rsi:strategy-history";
const MAX_HISTORY_ENTRIES = 50;

async function appendStrategyHistory(
  store: MemoryStore,
  entry: {
    switch?: StrategySwitch;
    trend?: QualityTrendPoint;
    adaptation?: BetaAdaptation;
    run?: RunEvent;
  },
): Promise<void> {
  try {
    const node = await store.getNodeByLabel("project", HISTORY_NODE_LABEL).catch(() => null);
    const meta = (node?.metadata as Record<string, unknown> | null) ?? {};
    const switches = (meta.switches as StrategySwitch[]) ?? [];
    const trends = (meta.trends as QualityTrendPoint[]) ?? [];
    const adaptations = (meta.adaptations as BetaAdaptation[]) ?? [];
    const runs = (meta.runs as RunEvent[]) ?? [];

    if (entry.switch) switches.push(entry.switch);
    if (entry.trend) trends.push(entry.trend);
    if (entry.adaptation) adaptations.push(entry.adaptation);
    if (entry.run) runs.push(entry.run);

    const trimmedSwitches = switches.slice(-MAX_HISTORY_ENTRIES);
    const trimmedTrends = trends.slice(-MAX_HISTORY_ENTRIES);
    const trimmedAdaptations = adaptations.slice(-MAX_HISTORY_ENTRIES);
    const trimmedRuns = runs.slice(-MAX_HISTORY_ENTRIES);

    const content = `## Dream-RSI Strategy History\n\nLast ${trimmedTrends.length} quality trend points, ${trimmedRuns.length} run events, ${trimmedSwitches.length} strategy switches, ${trimmedAdaptations.length} beta adaptations.`;

    const metadata = {
      switches: trimmedSwitches,
      trends: trimmedTrends,
      adaptations: trimmedAdaptations,
      runs: trimmedRuns,
      updatedAt: Date.now(),
    };

    if (node) {
      await store.updateNode(node.id, { content, metadata });
    } else {
      await store.createNode({
        scope: "project",
        label: HISTORY_NODE_LABEL,
        content,
        level: 0,
        importance: 0.6,
        type: "fact",
        source: "auto_extract",
        tags: ["dream-rsi", "history"],
        metadata,
      });
    }
  } catch (err) {
    memLog("warn", "dream-rsi", `Failed to record strategy history: ${err}`);
  }
}

export async function recordHistoryOnPersist(
  store: MemoryStore,
  previousStrategyId: string | undefined,
  previousScore: number | undefined,
  result: ReplayResult,
  betaAdaptation?: BetaAdaptation,
): Promise<void> {
  if (result.queriesReplayed === 0 || result.strategies.length === 0) return;
  const winning = result.strategies.find(s => s.strategyId === result.bestStrategyId);
  if (!winning) return;

  const sw: StrategySwitch | undefined = previousStrategyId && previousStrategyId !== result.bestStrategyId
    ? { timestamp: Date.now(), from: previousStrategyId, to: result.bestStrategyId, scoreBefore: previousScore, scoreAfter: winning.avgScore }
    : undefined;

  const timestamp = Date.now();
  const entry: { trend: QualityTrendPoint; switch?: StrategySwitch; adaptation?: BetaAdaptation; run: RunEvent } = {
    trend: {
      timestamp,
      strategyId: result.bestStrategyId,
      score: winning.avgScore,
      queriesReplayed: result.queriesReplayed,
      sessionsReplayed: result.sessionsReplayed,
    },
    run: {
      timestamp,
      kind: "replay",
      outcome: result.outcome ?? "completed",
      bestStrategyId: result.bestStrategyId,
      score: winning.avgScore,
      ...(previousScore !== undefined ? { previousScore } : {}),
      ...(result.revision !== undefined ? { revision: result.revision } : {}),
      queriesReplayed: result.queriesReplayed,
      sessionsReplayed: result.sessionsReplayed,
      strategies: result.strategies.map(({ details: _details, ...rest }) => rest),
    },
  };
  if (sw) entry.switch = sw;
  if (betaAdaptation) entry.adaptation = betaAdaptation;

  await appendStrategyHistory(store, entry);
}

/** Record a node-sweep round in the strategy-history activity feed.
 *  No-op sweeps (nothing promoted/demoted/superseded) are not recorded —
 *  they would flood the timeline with noise every idle round. */
export async function recordSweepOnPersist(
  store: MemoryStore,
  sweep: { promoted: number; demoted: number; superseded: number },
): Promise<void> {
  if (sweep.promoted === 0 && sweep.demoted === 0 && sweep.superseded === 0) return;
  await appendStrategyHistory(store, {
    run: {
      timestamp: Date.now(),
      kind: "sweep",
      promoted: sweep.promoted,
      demoted: sweep.demoted,
      superseded: sweep.superseded,
    },
  });
}

export interface DreamRsiDashboardData {
  activeStrategy: {
    strategyId: string;
    score: number;
    scoreHistory: number[];
    queriesReplayed: number;
    sessionsReplayed: number;
    updatedAt: number;
  } | null;
  history: {
    switches: StrategySwitch[];
    trends: QualityTrendPoint[];
    adaptations: BetaAdaptation[];
    runs: RunEvent[];
  };
  injectionStats: {
    strategy: string;
    count: number;
    upvotes: number;
    downvotes: number;
    avgEffectiveness: number;
    successes: number;
    failures: number;
  }[];
}

export async function getDreamRsiDashboard(store: MemoryStore): Promise<DreamRsiDashboardData> {
  let activeStrategy: DreamRsiDashboardData["activeStrategy"] = null;
  try {
    const node = await store.getNodeByLabel("project", "dream-rsi:active-strategy");
    const meta = (node.metadata as Record<string, unknown> | null) ?? {};
    activeStrategy = {
      strategyId: (meta.strategyId as string) ?? "unknown",
      score: (meta.score as number) ?? 0,
      scoreHistory: (meta.scoreHistory as number[]) ?? [],
      queriesReplayed: (meta.queriesReplayed as number) ?? 0,
      sessionsReplayed: (meta.sessionsReplayed as number) ?? 0,
      updatedAt: (meta.updatedAt as number) ?? 0,
    };
  } catch { /* no active strategy yet */ }

  let history: DreamRsiDashboardData["history"] = { switches: [], trends: [], adaptations: [], runs: [] };
  try {
    const node = await store.getNodeByLabel("project", HISTORY_NODE_LABEL);
    const meta = (node.metadata as Record<string, unknown> | null) ?? {};
    history = {
      switches: (meta.switches as StrategySwitch[]) ?? [],
      trends: (meta.trends as QualityTrendPoint[]) ?? [],
      adaptations: (meta.adaptations as BetaAdaptation[]) ?? [],
      runs: (meta.runs as RunEvent[]) ?? [],
    };
  } catch { /* no history yet */ }

  let injectionStats: DreamRsiDashboardData["injectionStats"] = [];
  try {
    // Real feedback: grouped injection_metrics by rerank_strategy
    // (upvotes/downvotes are column sums, avgEffectiveness is AVG(score)).
    injectionStats = await store.getInjectionFeedbackByStrategy();
    // Shrinkage (HarnessKG Eq. 3): per-strategy avgEffectiveness is a mean
    // over very different row counts — a strategy with 1 upvote must not
    // out-display one proven over 12 votes. Pull each toward the row-count-
    // weighted population mean with n0 = 8 (same pseudo-count as replay).
    const n0 = 8;
    const totalN = injectionStats.reduce((s, x) => s + x.count, 0);
    if (n0 > 0 && totalN > 0) {
      const muBar = injectionStats.reduce((s, x) => s + x.avgEffectiveness * x.count, 0) / totalN;
      injectionStats = injectionStats.map(x => ({
        ...x,
        avgEffectiveness: shrunkMean(x.avgEffectiveness * x.count, x.count, muBar, n0),
      }));
    }
  } catch { /* store without feedback stats yet */ }

  return { activeStrategy, history, injectionStats };
}
