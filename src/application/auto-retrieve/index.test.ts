import { describe, expect, test } from "bun:test";
import { createAutoRetrieveHook } from "./index";
import type { MemoryStore } from "../../storage/sqlite";
import type { MemConfig } from "../../infrastructure/config/config";
import type { SessionApi } from "../../domain/ports/SessionApi";
import type { MessageView } from "../../plugin/hooks/types";

function makeConfig(): MemConfig {
  return {
    enabled: true,
    autoRetrieve: {
      enabled: true,
      candidateCount: 30,
      maxInjectNodes: 5,
      maxInjectPlaybooks: 3,
      minQueryLength: 10,
      injectionCooldownMs: 30000,
      minInjectionScore: 0,
      llmJudgeEnabled: false,
      excludeTypes: ["research"],
    },
    ollama: { enabled: false, baseUrl: "", model: "", mode: "binary", strategy: "llm" },
  } as MemConfig;
}

// Three equally-scored "fact" nodes (fallback score 0.7 × 0.6 = 0.42 ≥ the
// 0.4 fact threshold, score gap 0 < 0.15) → gate selects AND reports
// `uncertain`, which is exactly the condition that triggers refinement.
function makeNodes() {
  return [
    { id: "n1", label: "fact:one", content: "alpha bravo charlie delta echo", type: "fact", importance: 0.6, confidence: 0.8, usefulnessScore: 3, accessCount: 0, updatedAt: null, level: 1 },
    { id: "n2", label: "fact:two", content: "foxtrot golf hotel india juliet", type: "fact", importance: 0.6, confidence: 0.8, usefulnessScore: 3, accessCount: 0, updatedAt: null, level: 1 },
    { id: "n3", label: "fact:three", content: "kilo lima mike november oscar", type: "fact", importance: 0.6, confidence: 0.8, usefulnessScore: 3, accessCount: 0, updatedAt: null, level: 1 },
  ];
}

function makeMessages(): MessageView[] {
  return [
    { role: "user", parts: [{ type: "text", text: "start working" }] },
    { role: "assistant", parts: [{ type: "reasoning", text: "I should look up prior context before answering" }] },
    { role: "assistant", parts: [{ type: "tool-call", name: "memory_search", input: { query: "prior context lookup" } }] },
    {
      role: "user",
      parts: [{
        type: "tool-result",
        name: "memory_search",
        text: `<!--memory-search-index:[{"id":"n1","label":"fact:one"},{"id":"n2","label":"fact:two"},{"id":"n3","label":"fact:three"}]-->`,
      }],
    },
  ];
}

describe("createAutoRetrieveHook — refinement storm guard (efficiency #3)", () => {
  test("uncertain gate refines at most once per session; injection still flows afterwards", async () => {
    const generateCalls: string[] = [];
    const session = {
      generate: async ({ prompt }: { prompt: string }) => {
        generateCalls.push(prompt);
        return '"refined memory query"';
      },
    } as unknown as SessionApi;

    const nodes = makeNodes();
    const store = {
      getNodesByIds: async (ids: string[]) => nodes.filter(n => ids.includes(n.id)),
      searchBM25: async () => nodes.map(node => ({ node, score: 0.5 })),
      logInjectionMetrics: async () => {},
    } as unknown as MemoryStore;

    const hook = createAutoRetrieveHook({
      store,
      config: makeConfig(),
      session,
      currentSessionId: { value: "ses-p2" },
      log: () => {},
    });
    const transform = hook.messages!;
    const event = () => ({ messages: makeMessages(), model: { providerID: "test", id: "test-model" } });

    // Turn 1: gate uncertain → one LLM rewrite + BM25 re-search + re-gate.
    const first = event();
    await transform(first);
    expect(generateCalls).toHaveLength(1);
    expect(first.messages[3]!.parts[0]!.text).toContain("Reranked Memory Results");

    // Turn 2: gate uncertain again, but the per-session budget is spent —
    // no second rewrite; the first gate result stands and injection proceeds.
    const second = event();
    await transform(second);
    expect(generateCalls).toHaveLength(1);
    expect(second.messages[3]!.parts[0]!.text).toContain("Reranked Memory Results");
  });
});
