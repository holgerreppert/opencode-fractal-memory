import { rerankCandidates, toGateInput, type RerankedItem, type RerankDeps } from "./rerankers";
import { fallbackScore } from "./scoring";
import { computeGate } from "../gate";
import type { Candidate } from "./scoring";
import type { RankWeights } from "../../domain/ranking/weights";
import type { MemoryStore } from "../../storage/sqlite";

/** Phase 4 ⑥⑦: union parsed candidates with supplementary wide-retrieve results (dedupe by id). */
export function unionCandidates(a: Candidate[], b: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const c of [...a, ...b]) {
    if (!seen.has(c.id)) {
      seen.add(c.id);
      out.push(c);
    }
  }
  return out;
}

/** Phase 4 ⑥⑦: supplementary hybrid search (limit = candidateCount), mapped to Candidates. Fails open → empty. */
export async function wideRetrieve(
  store: MemoryStore,
  query: string,
  limit: number,
  featureWeights?: Partial<RankWeights>,
  rrfK?: number,
): Promise<Candidate[]> {
  try {
    const { searchNodes } = await import("../search");
    const { generateEmbedding } = await import("../../infrastructure/llm/embeddings");
    const results = await searchNodes(store, generateEmbedding, query, {
      mode: "hybrid",
      limit,
      featureWeights,
      ...(rrfK !== undefined ? { rrfK } : {}),
    });
    return results.map(r => ({
      id: r.node.id,
      label: r.node.label ?? "",
      content: r.node.content ?? "",
      importance: r.node.importance,
      confidence: r.node.confidence ?? 0.5,
      usefulnessScore: r.node.usefulnessScore ?? 0,
      accessCount: r.node.accessCount ?? 0,
      updatedAt: r.node.updatedAt,
      type: r.node.type,
      level: r.node.level,
    }));
  } catch {
    return [];
  }
}

/**
 * Phase 4 ⑥⑦: pre-gate (cheap cascade) first; the rerank only runs when
 * the gate is uncertain (top selected but gap < delta threshold), and then
 * on the top kRerank (config) by pre-gate order — the tail beyond kRerank
 * is dropped before the gate.
 */
export async function resolveOrdered(deps: RerankDeps, query: string, candidates: Candidate[]): Promise<RerankedItem[]> {
  const pre = fallbackScore(candidates, query);
  const candidateMap = new Map(candidates.map(c => [c.id, c]));
  const preItems: RerankedItem[] = pre.map(p => ({
    id: p.id,
    label: p.label,
    content: p.content,
    score: p.score,
    type: candidateMap.get(p.id)?.type ?? null,
    level: candidateMap.get(p.id)?.level ?? 0,
  }));
  const preGate = computeGate(toGateInput(preItems, candidateMap));
  // Skip the rerank when blocked (selected=0) or decisive (gap >= threshold).
  if (preGate.gated || !preGate.uncertain) {
    return preItems;
  }
  // Uncertain: narrow-rerank the top kRerank (config) by pre-gate order;
  // the tail beyond kRerank is dropped before the gate.
  const kRerank = deps.kRerank ?? 20;
  const topIds = new Set(preItems.slice(0, kRerank).map(i => i.id));
  const top = candidates.filter(c => topIds.has(c.id));
  return await rerankCandidates(deps, query, top);
}
