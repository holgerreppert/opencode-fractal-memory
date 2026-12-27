import { rerankStrategyLabel, toGateInput, type RerankedItem } from "./rerankers";
import {
  findMemorySearchResult,
  extractLastAgentQuery,
  extractLastAgentReasoning,
  extractFooterLines,
  isSubstantiveQuery,
  type MessagesHook,
} from "./messages";
import { parseCandidates } from "./candidates";
import type { MemConfig } from "../../infrastructure/config/config";
import type { MemoryStore } from "../../storage/sqlite";
import type { SessionApi } from "../../domain/ports/SessionApi";
import { unionCandidates, wideRetrieve, resolveOrdered } from "./phase4";

import { computeGate } from "../gate";
import { selectMMR } from "../mmr";
import { rewriteQuery } from "../query-refinement";
import { injectionMarker, recordInjection } from "../injection-visibility";

export interface AutoRetrieveDeps {
  store: MemoryStore;
  config: MemConfig;
  session?: SessionApi | undefined;
  currentSessionId?: { value: string } | undefined;
  log: (level: "debug" | "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}


export function createAutoRetrieveHook(deps: AutoRetrieveDeps): Record<string, MessagesHook> {
  const { store, config, session, currentSessionId, log } = deps;
  const ollamaConfig = config.ollama;
  const llmJudgeEnabled = config.autoRetrieve?.llmJudgeEnabled !== false;
  const rerankDeps = {
    session,
    currentSessionId,
    ollama: ollamaConfig,
    llmJudgeEnabled,
    kRerank: config.autoRetrieve?.kRerank ?? 20,
    log,
  };

  // Query-refinement storm guard (RAG efficiency review #3): an "uncertain"
  // gate (delta < 0.15) is common, and one refine = LLM rewrite + BM25
  // re-search + full re-rerank + re-gate ≈ 2× pipeline latency on the hot
  // path. Budget: at most one refinement per session — past it the first
  // gate result stands (fail-open; thresholds and gate logic untouched).
  const REFINE_BUDGET_PER_SESSION = 1;
  const refineUsed = new Map<string, number>();

  if (!config.autoRetrieve?.enabled) {
    return {};
  }

  return {
    messages: async (event) => {
      const pipelineStart = Date.now();
      const messages = event.messages;
      if (!messages || messages.length === 0) return;

      const memoryResult = findMemorySearchResult(messages);
      if (!memoryResult || !memoryResult.part.text) return;

      const agentReasoning = extractLastAgentReasoning(messages);
      if (!agentReasoning) {
        log("debug", "memory-rerank: No agent reasoning found for judge context");
        return;
      }

      log("info", "memory-rerank: Reranking memory_search results", {
        resultLength: memoryResult.part.text.length,
        contextLength: agentReasoning.length,
        ollamaEnabled: ollamaConfig?.enabled,
      });

      try {
        // Per-stage timings → injection_metrics.stage_timings (measure before
        // optimizing; see RAG efficiency review). Integer-ish ms via one decimal.
        const ms = (t: number) => Math.round((performance.now() - t) * 10) / 10;

        const tHydrate = performance.now();
        const parsed = await parseCandidates(memoryResult.part.text, store);
        const hydrateMs = ms(tHydrate);

        // Phase 4 ⑥⑦ wide-retrieve: supplementary hybrid search unioned
        // with the parsed candidates (dedupe by id).
        const wideQuery = extractLastAgentQuery(messages) ?? agentReasoning.slice(0, 200);
        const extra = await wideRetrieve(store, wideQuery, config.autoRetrieve?.candidateCount ?? 30, config.ranking?.featureWeights, config.ranking?.rrfK);
        const candidates = unionCandidates(parsed, extra);
        if (candidates.length < 2) {
          log("debug", "memory-rerank: Not enough candidates to rerank", { count: candidates.length });
          return;
        }

        const tRerank = performance.now();
        let ordered: RerankedItem[] = await resolveOrdered(rerankDeps, wideQuery, candidates);
        const rerankMs = ms(tRerank);

        if (ordered.length === 0) return;

        // Build a map from ordered items back to full candidate data
        const candidateMap = new Map(candidates.map(c => [c.id, c]));

        // 1. Injection Gate
        const tGate = performance.now();
        const gateResult = computeGate(toGateInput(ordered, candidateMap));
        const gateMs = ms(tGate);

        log("info", "memory-rerank: Gate result", {
          totalCandidates: ordered.length,
          selected: gateResult.selected.length,
          uncertain: gateResult.uncertain,
          gated: gateResult.gated,
        });

        let finalItems = gateResult.selected;

        // 2. Query Refinement (if gate says uncertain, and the per-session
        // refinement budget still allows it — storm guard, efficiency #3)
        let refineMs: number | undefined;
        const refineSid = currentSessionId?.value ?? "default";
        const refineUsedCount = refineUsed.get(refineSid) ?? 0;
        if (gateResult.uncertain && session && refineUsedCount >= REFINE_BUDGET_PER_SESSION) {
          log("info", "memory-rerank: Refinement budget exhausted, keeping gate result", {
            used: refineUsedCount,
            budget: REFINE_BUDGET_PER_SESSION,
          });
        }
        if (gateResult.uncertain && session && refineUsedCount < REFINE_BUDGET_PER_SESSION) {
          if (refineUsed.size > 64) {
            const oldest = refineUsed.keys().next().value;
            if (oldest !== undefined) refineUsed.delete(oldest);
          }
          refineUsed.set(refineSid, refineUsedCount + 1);
          log("info", "memory-rerank: Gate uncertain, attempting query refinement");
          const tRefine = performance.now();

          // Content-free queries (injection-quality decision 2026-12-24):
          // acks/meta-continue carry no retrieval signal — skip the rewrite
          // (and its re-search) and keep the original order. Fails open:
          // unrecognized text stays substantive → normal path.
          const rewritten = isSubstantiveQuery(wideQuery)
            ? await rewriteQuery(session, event.model, {
                originalQuery: wideQuery,
                reasoningContext: agentReasoning,
                topLabels: ordered.slice(0, 3).map(i => i.label),
                topScores: ordered.slice(0, 3).map(i => i.score),
              })
            : null;

          if (rewritten) {
            log("info", "memory-rerank: Rewrote query", { original: wideQuery.slice(0, 80), rewritten });

            // Re-search with rewritten query via BM25 (no embedding needed)
            const { searchNodes } = await import("../search");
            const { generateEmbedding } = await import("../../infrastructure/llm/embeddings");
            const newResults = await searchNodes(store, generateEmbedding, rewritten, {
              mode: "bm25",
              limit: 30,
              featureWeights: config.ranking?.featureWeights,
            });

            if (newResults.length >= 2) {
              const newCandidates = newResults.map(r => ({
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

              // Re-resolve with Phase 4 caps (pre-gate skip rule + kRerank
              // narrow-rerank cap) instead of reranking everything.
              const newOrdered = await resolveOrdered(rerankDeps, wideQuery, newCandidates);
              const newCandidateMap = new Map(newCandidates.map(c => [c.id, c]));

              // Re-apply gate on refined results
              const refinedGate = computeGate(toGateInput(newOrdered, newCandidateMap));

              if (!refinedGate.gated) {
                log("info", "memory-rerank: Refinement improved results", {
                  before: gateResult.selected.length,
                  after: refinedGate.selected.length,
                });
                finalItems = refinedGate.selected;
                ordered = newOrdered.map(item => ({
                  id: item.id,
                  label: item.label,
                  content: item.content,
                  score: item.score,
                  type: newCandidateMap.get(item.id)?.type as string | null ?? null,
                  level: newCandidateMap.get(item.id)?.level ?? 0,
                }));
              } else {
                log("info", "memory-rerank: Refinement still below threshold, keeping original results");
              }
            }
          }
          refineMs = ms(tRefine);
        }

        if (finalItems.length === 0) {
          log("info", "memory-rerank: Gate blocked injection — all candidates below threshold");
          return;
        }

        // 3. MMR Selection (diversity-aware subset)
        const baseMaxInject = config.autoRetrieve?.maxInjectNodes ?? 5;
        let maxInject = baseMaxInject;
        try {
          const recentMetrics = await store.getInjectionMetrics(20);
          if (recentMetrics.length >= 3) {
            const successRate = recentMetrics.filter(m =>
              (m.effectivenessScore ?? 0) > 0.5 || (m.injectionUpvotes ?? 0) > (m.injectionDownvotes ?? 0)
            ).length / recentMetrics.length;
            maxInject = Math.max(2, Math.min(10, Math.round(baseMaxInject * (1.2 - successRate * 0.5))));
          }
        } catch { /* use static fallback */ }
        let mmrItems = finalItems;
        let mmrMs: number | undefined;

        if (finalItems.length > maxInject) {
          const tMmr = performance.now();
          // Batch-fetch embeddings for MMR diversity — ONE query per DB, not one getNode per item.
          const embeddings = new Map<string, number[]>();
          const mmrIds = [...new Set(finalItems.slice(0, 20).map(i => i.id))];
          const mmrNodes = await store.getNodesByIds(mmrIds).catch(() => []);
          for (const node of mmrNodes) {
            if (node.embedding) embeddings.set(node.id, node.embedding);
          }

          mmrItems = selectMMR(finalItems, embeddings, maxInject);
          mmrMs = ms(tMmr);

          log("info", "memory-rerank: MMR selected", {
            before: finalItems.length,
            after: mmrItems.length,
          });
        }

        // Log injection metrics
        const nodeTypes: Record<string, number> = {};
        for (const item of mmrItems) {
          const t = item.type ?? "unknown";
          nodeTypes[t] = (nodeTypes[t] ?? 0) + 1;
        }
        try {
          const preIds = candidates.map(c => c.id);
          const postIds = mmrItems.map(i => i.id);
          const scores = mmrItems.map(i => i.score);
          const strategy = rerankStrategyLabel(rerankDeps);
          const queryText = extractLastAgentQuery(messages);

          await store.logInjectionMetrics(currentSessionId?.value ?? "unknown", {
            injectedNodeCount: mmrItems.length,
            injectedTokens: mmrItems.reduce((s, i) => s + (i.content.length / 4), 0),
            injectionMode: "auto_retrieve",
            queryText: queryText ?? "",
            preRerankIds: preIds,
            postRerankIds: postIds,
            rerankScores: scores,
            rerankStrategy: strategy,
            rerankDurationMs: Date.now() - pipelineStart,
            stageTimings: {
              hydrate: hydrateMs,
              rerank: rerankMs,
              gate: gateMs,
              ...(refineMs !== undefined ? { refine: refineMs } : {}),
              ...(mmrMs !== undefined ? { mmr: mmrMs } : {}),
              total: Date.now() - pipelineStart,
            },
            injectedNodeTypes: nodeTypes,
            injectedContent: mmrItems.slice(0, 10).map(i => ({
              label: i.label,
              type: i.type ?? "unknown",
              snippet: i.content.slice(0, 300),
            })),
          });
        } catch {
          // best-effort
        }

        // 4. Format results
        const footerLines = extractFooterLines(memoryResult.part.text);

        const gateNote = gateResult.uncertain ? `\n*Gate: uncertain (score gap < ${(0.15 * 100).toFixed(0)}% between top results), showing top candidates only*\n` : "";
        const markerLine = injectionMarker(config, "auto-retrieve", `${mmrItems.length} reranked node(s)`);
        const resultLines: string[] = [
          ...(markerLine ? [markerLine, ""] : []),
          `## Reranked Memory Results (${mmrItems.length} matches)`,
          gateNote,
        ];

        const rerankStrategy = rerankStrategyLabel(rerankDeps);
        recordInjection(config, "auto-retrieve", `${mmrItems.length} node(s): ${mmrItems.map(i => i.label).join(", ")} (strategy=${rerankStrategy})`);

        for (const item of mmrItems) {
          const scorePct = (item.score * 100).toFixed(0);
          resultLines.push(`### ${item.label} — ${scorePct}% relevance`);
          resultLines.push(item.content.slice(0, 300) + (item.content.length > 300 ? "..." : ""));
          resultLines.push("");
        }

        if (footerLines.length > 0) {
          resultLines.push(...footerLines);
        }

        messages[memoryResult.msgIdx]!.parts[memoryResult.partIdx] = {
          ...memoryResult.part,
          text: resultLines.join("\n"),
        };
      } catch (err) {
        log("warn", "memory-rerank: Reranking failed", {
          error: String(err),
        });
      }
    },
  };
}
