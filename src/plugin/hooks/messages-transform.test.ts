import { describe, expect, test, setSystemTime } from "bun:test";
import { createMessagesTransformHandler } from "./messages-transform";
import type { MemoryStore } from "../../storage/sqlite";
import type { MemConfig } from "../../infrastructure/config/config";

function makeConfig(overrides?: Record<string, unknown>): MemConfig {
  return {
    enabled: true,
    autoRetrieve: { enabled: true, topK: 3, minScore: 0.5, ollamaUrl: "", useOllama: false, useOnnx: false },
    memoryCompression: { enabled: false, minLevel: 1, targetLevel: 3, maintenanceInterval: 3600000, llmCompressOnAccess: false, llmCompressOnSet: false },
    outputCompression: { enabled: false, maxLines: 50, excludeCommands: [], alwaysFullOnFailure: false, relevanceTrimmingEnabled: false },
    sessionManagement: { enabled: false },
    embedding: { enabled: false, model: "all-MiniLM-L6-v2", dimension: 384 },
    errorPruning: { enabled: false, turns: 1, protectedTools: [] },
    toolDedup: { enabled: false, maxCacheEntries: 100, protectedTools: [], turnProtectionTurns: 2 },
    ...overrides,
  } as MemConfig;
}

function makeMockStore(): MemoryStore {
  return {
    drilldownQuery: async (_query: string, _limit: number) => [
      {
        node: {
          id: "node-1",
          label: "test:memory-1",
          content: "This is a test memory node with useful context information for testing purposes.",
          type: "note",
          importance: 0.8,
          usefulnessScore: 3,
        },
        score: 0.95,
      },
      {
        node: {
          id: "node-2",
          label: "test:memory-2",
          content: "This is another test memory node with additional context.",
          type: "fact",
          importance: 0.6,
          usefulnessScore: 2,
        },
        score: 0.85,
      },
    ],
    getInjectionNodeIds: async () => [],
    logInjectionMetrics: async () => {},
  } as unknown as MemoryStore;
}

function makeEmptyStore(): MemoryStore {
  return {
    drilldownQuery: async () => [],
  } as unknown as MemoryStore;
}

describe("createMessagesTransformHandler", () => {
  test("returns empty object when autoRetrieve disabled", () => {
    const config = makeConfig({ autoRetrieve: { enabled: false } });
    const handler = createMessagesTransformHandler({} as MemoryStore, config);
    expect(Object.keys(handler)).toHaveLength(0);
  });

  test("injects memory context for user messages with context", async () => {
    const store = makeMockStore();
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config);

    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about test memory" }] },
      ],
    };

    const transform = handler["messages"];
    if (transform) {
      await transform({ sessionID: "ses_test", messages: output.messages });
    }

    // Should have injected a memory context message before the last user message
    expect(output.messages.length).toBe(4);
    const injected = output.messages[2]!;
    expect(injected.role).toBe("user");
    expect(injected.parts[0]?.text).toContain("<memory_context>");
    expect(injected.parts[0]?.text).toContain("test:memory-1");
  });

  test("injected block invites explicit rating with its entry labels", async () => {
    const store = makeMockStore();
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config, { value: "ses-rate-invite" });

    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about test memory" }] },
      ],
    };

    const transform = handler["messages"]!;
    await transform({ sessionID: "ses_test", messages: output.messages });

    const injected = output.messages.find(m => m.parts[0]?.text?.includes("<memory_context>"));
    expect(injected).toBeDefined();
    expect(injected!.parts[0]!.text).toContain('learn(mode="rate"');
    expect(injected!.parts[0]!.text).toContain("test:memory-1");
  });

  test("skips injection when store returns no results", async () => {
    const store = makeEmptyStore();
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config);

    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "hello" }] },
        { role: "assistant", parts: [{ type: "text", text: "hi" }] },
        { role: "user", parts: [{ type: "text", text: "anything?" }] },
      ],
    };

    const transform = handler["messages"];
    if (transform) {
      await transform({ sessionID: "ses_test", messages: output.messages });
    }

    expect(output.messages.length).toBe(3);
  });

  test("skips injection for too few messages", async () => {
    const store = makeMockStore();
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config);

    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "hi" }] },
        { role: "assistant", parts: [{ type: "text", text: "hello" }] },
      ],
    };

    const transform = handler["messages"];
    if (transform) {
      await transform({ sessionID: "ses_test", messages: output.messages });
    }

    expect(output.messages.length).toBe(2);
  });

  test("filters low-importance nodes in normal phase via autoInjection.minScore", async () => {
    const store = makeMockStore();
    const config = makeConfig({ autoInjection: { enabled: true, injectOn: "always", maxResults: 3, maxTokens: 2000, minScore: 0.7 } });
    const handler = createMessagesTransformHandler(store, config);

    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about test memory" }] },
      ],
    };

    const transform = handler["messages"];
    if (transform) {
      await transform({ sessionID: "ses_test", messages: output.messages });
    }

    // Only the 0.8 node passes the 0.7 gate; the 0.6 node is dropped
    const injected = output.messages.find(m => m.parts[0]?.text?.includes("<memory_context>"));
    expect(injected).toBeDefined();
    expect(injected!.parts[0]!.text).toContain("test:memory-1");
    expect(injected!.parts[0]!.text).not.toContain("test:memory-2");
  });

  test("Bug 4: usefulness floor excludes downvoted / near-zero nodes (usefulness < 0.5)", async () => {
    // node-hated: importance 0.95 (would pass every other gate) but downvoted
    // to 0.03 — the 14,099-row audit's profile; the old >0 floor let it through.
    const store = {
      drilldownQuery: async () => [
        {
          node: {
            id: "node-hated", label: "coresuite-wartungsbericht-api-fields",
            content: "Repeatedly downvoted node that must never be injected again.",
            type: "note", importance: 0.95, usefulnessScore: 0.03,
          },
          score: 0.99,
        },
        {
          node: {
            id: "node-ok", label: "test:memory-ok",
            content: "A healthy node with useful context information.",
            type: "note", importance: 0.8, usefulnessScore: 3,
          },
          score: 0.9,
        },
      ],
    } as unknown as MemoryStore;
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config, { value: "ses-usefulness" });
    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about test memory" }] },
      ],
    };
    await handler["messages"]!({ sessionID: "ses_usefulness", messages: output.messages });
    const injected = output.messages.find(m => m.parts[0]?.text?.includes("<memory_context>"));
    expect(injected).toBeDefined();
    expect(injected!.parts[0]!.text).toContain("test:memory-ok");
    expect(injected!.parts[0]!.text).not.toContain("coresuite-wartungsbericht-api-fields");
  });

  test("content-free user turn (padded ack) skips search + injection (injection-quality 2026-12-24)", async () => {
    const store = makeMockStore();
    const config = makeConfig();
    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        // ≥10 chars (past the length guard) but every word is an ack —
        // must not trigger the drilldown search or any injection.
        { role: "user", parts: [{ type: "text", text: "okay great thanks!" }] },
      ],
    };
    let searched = false;
    const spyStore = {
      ...store,
      drilldownQuery: async (...a: Parameters<typeof store.drilldownQuery>) => {
        searched = true;
        return store.drilldownQuery(...a);
      },
    } as unknown as MemoryStore;
    const handler = createMessagesTransformHandler(spyStore, config, { value: "ses-content-free" });
    await handler["messages"]!({ sessionID: "ses_content_free", messages: output.messages });
    expect(searched).toBe(false);
    const injected = output.messages.find(m => m.parts[0]?.text?.includes("<memory_context>"));
    expect(injected).toBeUndefined();
  });

  test("Bug 5: rate-invite carries node IDs, not just labels", async () => {
    const store = makeMockStore();
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config, { value: "ses-invite" });
    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about test memory" }] },
      ],
    };
    await handler["messages"]!({ sessionID: "ses_invite", messages: output.messages });
    const injected = output.messages.find(m => m.parts[0]?.text?.includes("<memory_context>"));
    expect(injected).toBeDefined();
    const text = injected!.parts[0]!.text!;
    expect(text).toContain('learn(mode="rate", id="<node-id>"');
    expect(text).toContain('id="node-1" (test:memory-1)');
  });

  test("dedups per session: a node injected once is not re-injected the same session", async () => {
    const store = makeMockStore();
    const config = makeConfig();
    const sessionId = { value: "ses-dedup" };
    const handler = createMessagesTransformHandler(store, config, sessionId);

    const makeOutput = () => ({
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about test memory again" }] },
      ],
    });

    const transform = handler["messages"]!;

    // First turn: both nodes pass (minScore 0.05 default) → injected.
    const out1 = makeOutput();
    await transform({ sessionID: "ses_test", messages: out1.messages });
    expect(out1.messages.length).toBe(4);
    const injected1 = out1.messages[2]!;
    expect(injected1.parts[0]?.text).toContain("test:memory-1");

    // Second turn, same session: both nodes already seen → nothing injected.
    const out2 = makeOutput();
    await transform({ sessionID: "ses_test", messages: out2.messages });
    expect(out2.messages.length).toBe(3);
  });

  test("allows re-injection in a new session (dedup is per-session)", async () => {
    const store = makeMockStore();
    const config = makeConfig();
    const sessionId = { value: "ses-1" };
    const handler = createMessagesTransformHandler(store, config, sessionId);

    const makeOutput = () => ({
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about test memory once more" }] },
      ],
    });

    const transform = handler["messages"]!;

    const out1 = makeOutput();
    await transform({ sessionID: "ses_test", messages: out1.messages });
    expect(out1.messages.length).toBe(4);

    // New session id → fresh dedup set → injects again.
    sessionId.value = "ses-2";
    const out2 = makeOutput();
    await transform({ sessionID: "ses_test", messages: out2.messages });
    expect(out2.messages.length).toBe(4);
  });

  test("hydrates dedup from persisted injection history (survives restart)", async () => {
    // Simulates a plugin restart: the in-memory seen-set is empty, but the
    // store still knows node-1 was injected earlier in this session.
    const store = makeMockStore();
    (store as unknown as { getInjectionNodeIds: (s: string, l?: number) => Promise<string[]> }).getInjectionNodeIds =
      async () => ["node-1"];
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config, { value: "ses-hydrate" });

    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about test memory" }] },
      ],
    };
    await handler["messages"]!({ sessionID: "ses_test", messages: output.messages });

    const injected = output.messages.find(m => m.parts[0]?.text?.includes("<memory_context>"));
    expect(injected).toBeDefined();
    // node-1 comes back from history → only node-2 may be injected.
    expect(injected!.parts[0]!.text).toContain("test:memory-2");
    expect(injected!.parts[0]!.text).not.toContain("test:memory-1");
  });

  test("dedup hydration fails open when the history read throws", async () => {
    const store = makeMockStore();
    (store as unknown as { getInjectionNodeIds: () => Promise<string[]> }).getInjectionNodeIds =
      async () => { throw new Error("db locked"); };
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config, { value: "ses-hydrate-fail" });

    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about test memory" }] },
      ],
    };
    await handler["messages"]!({ sessionID: "ses_test", messages: output.messages });

    const injected = output.messages.find(m => m.parts[0]?.text?.includes("<memory_context>"));
    expect(injected).toBeDefined();
    expect(injected!.parts[0]!.text).toContain("test:memory-1");
  });

  test("injectionCooldownMs defers a second injection until the window passes", async () => {
    // Fresh candidates each turn (different query → drilldown cache miss).
    let call = 0;
    const store = {
      drilldownQuery: async () => {
        call += 1;
        const id = call <= 1 ? "node-a" : "node-b";
        return [{
          node: {
            id,
            label: `note:${id}`,
            content: `Fresh context node ${id} for the current question.`,
            type: "note",
            importance: 0.8,
            usefulnessScore: 3,
          },
          score: 0.95,
        }];
      },
      getInjectionNodeIds: async () => [],
      logInjectionMetrics: async () => {},
    } as unknown as MemoryStore;
    const config = makeConfig({ autoRetrieve: { enabled: true, injectionCooldownMs: 30000 } });
    const handler = createMessagesTransformHandler(store, config, { value: "ses-cooldown" });
    const transform = handler["messages"]!;

    const makeOutput = (n: number) => ({
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: `turn number ${n} with a fresh question` }] },
      ],
    });

    // Turn 1: injects node-a and starts the window.
    const out1 = makeOutput(1);
    await transform({ sessionID: "ses_test", messages: out1.messages });
    expect(out1.messages.length).toBe(4);

    // Turn 2 (same session, new candidates): inside the window → deferred.
    const out2 = makeOutput(2);
    await transform({ sessionID: "ses_test", messages: out2.messages });
    expect(out2.messages.length).toBe(3);

    // Past the window → node-b injects.
    try {
      setSystemTime(Date.now() + 31_000);
      const out3 = makeOutput(3);
      await transform({ sessionID: "ses_test", messages: out3.messages });
      expect(out3.messages.length).toBe(4);
      expect(out3.messages[2]!.parts[0]!.text).toContain("note:node-b");
    } finally {
      setSystemTime(); // restore the real clock
    }
  });

  test("injectionCooldownMs: 0 disables the rate limit", async () => {
    let call = 0;
    const store = {
      drilldownQuery: async () => {
        call += 1;
        const id = call <= 1 ? "node-a" : "node-b";
        return [{
          node: {
            id,
            label: `note:${id}`,
            content: `Fresh context node ${id} for the current question.`,
            type: "note",
            importance: 0.8,
            usefulnessScore: 3,
          },
          score: 0.95,
        }];
      },
      getInjectionNodeIds: async () => [],
      logInjectionMetrics: async () => {},
    } as unknown as MemoryStore;
    const config = makeConfig({ autoRetrieve: { enabled: true, injectionCooldownMs: 0 } });
    const handler = createMessagesTransformHandler(store, config, { value: "ses-cooldown-off" });
    const transform = handler["messages"]!;

    const makeOutput = (n: number) => ({
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: `turn number ${n} with a fresh question` }] },
      ],
    });

    const out1 = makeOutput(1);
    await transform({ sessionID: "ses_test", messages: out1.messages });
    expect(out1.messages.length).toBe(4);

    // No cooldown → the fresh candidate injects immediately.
    const out2 = makeOutput(2);
    await transform({ sessionID: "ses_test", messages: out2.messages });
    expect(out2.messages.length).toBe(4);
    expect(out2.messages[2]!.parts[0]!.text).toContain("note:node-b");
  });

  test("excludes research-type nodes from auto-injection by default", async () => {
    const store = {
      drilldownQuery: async () => [
        {
          node: {
            id: "node-r",
            label: "research:big-synthesis",
            content: "Comprehensive research synthesis that matches keywords but not intent.",
            type: "research",
            importance: 0.95,
            usefulnessScore: 3,
          },
          score: 0.99,
        },
        {
          node: {
            id: "node-n",
            label: "fix:relevant-bug",
            content: "Relevant fix for the current task.",
            type: "fix",
            importance: 0.6,
            usefulnessScore: 2,
          },
          score: 0.85,
        },
      ],
    } as unknown as MemoryStore;
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config, { value: "ses-exclude" });

    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "fix the memory bug now" }] },
      ],
    };

    const transform = handler["messages"]!;
    await transform({ sessionID: "ses_test", messages: output.messages });

    // High-importance research node is excluded by type; the fix node injects.
    const injected = output.messages.find(m => m.parts[0]?.text?.includes("<memory_context>"));
    expect(injected).toBeDefined();
    expect(injected!.parts[0]!.text).toContain("fix:relevant-bug");
    expect(injected!.parts[0]!.text).not.toContain("research:big-synthesis");
  });

  test("logs injectedTokens from the truncated block, not full node content", async () => {
    let captured: { injectedTokens: number } | null = null;
    const store = {
      drilldownQuery: async () => [
        {
          node: {
            id: "node-big",
            label: "note:big-node",
            content: "x".repeat(4000),
            type: "note",
            importance: 0.9,
            usefulnessScore: 3,
          },
          score: 0.95,
        },
      ],
      logInjectionMetrics: async (_sid: string, data: { injectedTokens: number }) => {
        captured = data;
      },
    } as unknown as MemoryStore;
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config, { value: "ses-tokens" });

    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about big node" }] },
      ],
    };

    const transform = handler["messages"]!;
    await transform({ sessionID: "ses_test", messages: output.messages });

    // Old formula reported 4000/4 = 1000t; the truncated ~300-char block is ~100t.
    expect(captured).not.toBeNull();
    expect(captured!.injectedTokens).toBeGreaterThan(0);
    expect(captured!.injectedTokens).toBeLessThan(200);
  });

  test("records per-stage timings in stageTimings", async () => {
    let captured: { stageTimings?: Record<string, number> } | null = null;
    const store = {
      drilldownQuery: async () => [
        {
          node: {
            id: "node-timing",
            label: "note:timing-node",
            content: "Some memory content for timing.",
            type: "note",
            importance: 0.9,
            usefulnessScore: 3,
          },
          score: 0.95,
        },
      ],
      logInjectionMetrics: async (_sid: string, data: { stageTimings?: Record<string, number> }) => {
        captured = data;
      },
    } as unknown as MemoryStore;
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config, { value: "ses-timings" });

    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about timing node" }] },
      ],
    };

    const transform = handler["messages"]!;
    await transform({ sessionID: "ses_test", messages: output.messages });

    expect(captured).not.toBeNull();
    const t = captured!.stageTimings!;
    expect(typeof t.search).toBe("number");
    expect(typeof t.judge).toBe("number");
    expect(typeof t.total).toBe("number");
    expect(t.total).toBeGreaterThanOrEqual(0);
    // hydrate only present when the dedup ledger was hydrated (first touch)
    expect(t.hydrate === undefined || typeof t.hydrate === "number").toBe(true);
  });

  test("records postRerankIds so Dream-RSI replay can score overlap", async () => {
    let captured: { postRerankIds?: string[] } | null = null;
    const store = {
      drilldownQuery: async () => [
        {
          node: {
            id: "node-abc",
            label: "note:injected-node",
            content: "Some memory content.",
            type: "note",
            importance: 0.9,
            usefulnessScore: 3,
          },
          score: 0.95,
        },
      ],
      logInjectionMetrics: async (_sid: string, data: { postRerankIds?: string[] }) => {
        captured = data;
      },
    } as unknown as MemoryStore;
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config, { value: "ses-post-rerank" });

    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about injected node" }] },
      ],
    };

    const transform = handler["messages"]!;
    await transform({ sessionID: "ses_test", messages: output.messages });

    expect(captured).not.toBeNull();
    expect(captured!.postRerankIds).toEqual(["node-abc"]);
  });

  function makeLearnedStore(strategyId: string, nodes: Array<{ id: string; label: string; content: string; type: string; importance: number; level: string }>) {
    const captured: Array<{ postRerankIds?: string[]; rerankStrategy?: string }> = [];
    const store = {
      drilldownQuery: async () => nodes.map(n => ({
        node: { id: n.id, label: n.label, content: n.content, type: n.type, importance: n.importance, usefulnessScore: 3 },
        score: 0.9,
        level: n.level,
      })),
      getNodeByLabel: async (_scope: string, label: string) =>
        label === "dream-rsi:active-strategy"
          ? { metadata: { strategyId, score: 0.7, updatedAt: Date.now() } }
          : null,
      logInjectionMetrics: async (_sid: string, data: { postRerankIds?: string[]; rerankStrategy?: string }) => {
        captured.push(data);
      },
    } as unknown as MemoryStore;
    return { store, captured };
  }

  const learnedOutput = () => ({
    messages: [
      { role: "user", parts: [{ type: "text", text: "first message" }] },
      { role: "assistant", parts: [{ type: "text", text: "response" }] },
      { role: "user", parts: [{ type: "text", text: "tell me about alpha bravo charlie delta" }] },
    ],
  });

  test("learned keyword mode reorders drilldown candidates and logs rerankStrategy=keyword", async () => {
    const { store, captured } = makeLearnedStore("keyword", [
      { id: "node-a", label: "note:unrelated-a", content: "zzz filler text nothing relevant here", type: "note", importance: 0.75, level: "summary" },
      { id: "node-b", label: "note:unrelated-b", content: "yyy other filler words only", type: "note", importance: 0.7, level: "summary" },
      { id: "node-c", label: "note:unrelated-c", content: "xxx more filler content", type: "note", importance: 0.65, level: "intermediate" },
      { id: "node-d", label: "note:match-d", content: "tell me about alpha bravo charlie delta — resolved in the auth fix", type: "note", importance: 0.4, level: "detail" },
    ]);
    const handler = createMessagesTransformHandler(store, makeConfig({ dreamRsi: { enabled: true, explorationRate: 0 } }), { value: "ses-learned-reorder" });
    const output = learnedOutput();
    await handler["messages"]!({ sessionID: "ses_test", messages: output.messages });

    expect(captured).toHaveLength(1);
    // Natural drilldown order is [a, b, c]; keyword rerank promotes the
    // term-matching detail node d into the top-3 cut.
    expect(captured[0]!.rerankStrategy).toBe("keyword");
    expect(captured[0]!.postRerankIds).toEqual(["node-d", "node-a", "node-b"]);
    const injected = output.messages.find(m => m.parts[0]?.text?.includes("<memory_context>"));
    expect(injected).toBeDefined();
    expect(injected!.parts[0]!.text).toContain("note:match-d");
  });

  test("band-preserving cap lets a different-level node displace the 3rd same-level node", async () => {
    const match = "tell me about alpha bravo charlie delta";
    const { store, captured } = makeLearnedStore("keyword", [
      { id: "node-s1", label: "note:summary-1", content: `${match} intro`, type: "note", importance: 0.9, level: "summary" },
      { id: "node-s2", label: "note:summary-2", content: `${match} overview`, type: "note", importance: 0.9, level: "summary" },
      { id: "node-s3", label: "note:summary-3", content: `${match} background`, type: "note", importance: 0.9, level: "summary" },
      { id: "node-d1", label: "note:detail-1", content: "unrelated detail node about something else", type: "note", importance: 0.5, level: "detail" },
    ]);
    const handler = createMessagesTransformHandler(store, makeConfig({ dreamRsi: { enabled: true, explorationRate: 0 } }), { value: "ses-learned-band" });
    const output = learnedOutput();
    await handler["messages"]!({ sessionID: "ses_test", messages: output.messages });

    expect(captured).toHaveLength(1);
    // Keyword ranks the three summaries first, but the cap (2/level) admits
    // only two of them; the fill phase pulls the detail node in instead of
    // the 3rd summary — the natural order would have been [s1, s2, s3].
    expect(captured[0]!.rerankStrategy).toBe("keyword");
    expect(captured[0]!.postRerankIds).toEqual(["node-s1", "node-s2", "node-d1"]);
  });

  test("applyToInjection=false keeps natural drilldown order and logs rerankStrategy=drilldown", async () => {
    const { store, captured } = makeLearnedStore("keyword", [
      { id: "node-a", label: "note:unrelated-a", content: "zzz filler text nothing relevant here", type: "note", importance: 0.75, level: "summary" },
      { id: "node-b", label: "note:unrelated-b", content: "yyy other filler words only", type: "note", importance: 0.7, level: "summary" },
      { id: "node-c", label: "note:unrelated-c", content: "xxx more filler content", type: "note", importance: 0.65, level: "intermediate" },
      { id: "node-d", label: "note:match-d", content: "tell me about alpha bravo charlie delta — resolved in the auth fix", type: "note", importance: 0.4, level: "detail" },
    ]);
    const config = makeConfig({ dreamRsi: { enabled: true, applyToInjection: false } });
    const handler = createMessagesTransformHandler(store, config, { value: "ses-learned-off" });
    const output = learnedOutput();
    await handler["messages"]!({ sessionID: "ses_test", messages: output.messages });

    expect(captured).toHaveLength(1);
    expect(captured[0]!.rerankStrategy).toBe("drilldown");
    expect(captured[0]!.postRerankIds).toEqual(["node-a", "node-b", "node-c"]);
  });

  test("exploration quota (rate=1) keeps drilldown order despite learned keyword mode", async () => {
    const { store, captured } = makeLearnedStore("keyword", [
      { id: "node-a", label: "note:unrelated-a", content: "zzz filler text nothing relevant here", type: "note", importance: 0.75, level: "summary" },
      { id: "node-b", label: "note:unrelated-b", content: "yyy other filler words only", type: "note", importance: 0.7, level: "summary" },
      { id: "node-c", label: "note:unrelated-c", content: "xxx more filler content", type: "note", importance: 0.65, level: "intermediate" },
      { id: "node-d", label: "note:match-d", content: "tell me about alpha bravo charlie delta — resolved in the auth fix", type: "note", importance: 0.4, level: "detail" },
    ]);
    // rate=1 → Math.random() < 1 always true → deterministic exploration row.
    const config = makeConfig({ dreamRsi: { enabled: true, explorationRate: 1 } });
    const handler = createMessagesTransformHandler(store, config, { value: "ses-exploration" });
    const output = learnedOutput();
    await handler["messages"]!({ sessionID: "ses_test", messages: output.messages });

    expect(captured).toHaveLength(1);
    // Learned keyword mode exists but the quota forces the natural
    // drilldown order — the row attributes to drilldown (counterfactual).
    expect(captured[0]!.rerankStrategy).toBe("drilldown");
    expect(captured[0]!.postRerankIds).toEqual(["node-a", "node-b", "node-c"]);
  });

  test("no learned strategy node → drilldown attribution (default path)", async () => {
    const captured: Array<{ rerankStrategy?: string }> = [];
    const store = {
      drilldownQuery: async () => [
        { node: { id: "node-1", label: "test:memory-1", content: "Some context.", type: "note", importance: 0.8, usefulnessScore: 3 }, score: 0.95 },
        { node: { id: "node-2", label: "test:memory-2", content: "More context.", type: "fact", importance: 0.6, usefulnessScore: 2 }, score: 0.85 },
      ],
      getNodeByLabel: async () => null,
      logInjectionMetrics: async (_sid: string, data: { rerankStrategy?: string }) => {
        captured.push(data);
      },
    } as unknown as MemoryStore;
    const handler = createMessagesTransformHandler(store, makeConfig(), { value: "ses-learned-default" });
    const output = learnedOutput();
    await handler["messages"]!({ sessionID: "ses_test", messages: output.messages });

    expect(captured).toHaveLength(1);
    expect(captured[0]!.rerankStrategy).toBe("drilldown");
  });

  test("bumps usefulness when the agent drills into an injected node", async () => {
    const updates: Array<{ id: string; u: Record<string, unknown> }> = [];
    const verdicts: Array<{ sid: string; id: string; used: boolean }> = [];
    const store = {
      drilldownQuery: async () => [
        {
          node: {
            id: "node-1",
            label: "test:memory-1",
            content: "Useful context the agent will drill into.",
            type: "note",
            importance: 0.8,
            usefulnessScore: 0.8,
            timesHelpful: 3,
          },
          score: 0.95,
        },
      ],
      getNode: async (id: string) => ({
        id,
        label: "test:memory-1",
        content: "Useful context the agent will drill into.",
        type: "note",
        importance: 0.8,
        usefulnessScore: 0.8,
        timesHelpful: 3,
      }),
      updateNode: async (id: string, u: Record<string, unknown>) => {
        updates.push({ id, u });
      },
      logInjectionMetrics: async () => {},
      recordInjectionNodeVerdict: async (sid: string, id: string, used: boolean) => {
        verdicts.push({ sid, id, used });
      },
    } as unknown as MemoryStore;
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config, { value: "ses-judge-use" });
    const transform = handler["messages"]!;

    // Turn 1: inject.
    const out1 = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me about test memory" }] },
      ],
    };
    await transform({ sessionID: "ses_test", messages: out1.messages });
    expect(out1.messages.length).toBe(4);
    expect(updates).toHaveLength(0);

    // Turn 2: agent drills into the injected node via a memory tool.
    const out2 = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "tool_use", name: "memory_get", input: { id: "node-1" } }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "tell me more about that node" }] },
      ],
    };
    await transform({ sessionID: "ses_test", messages: out2.messages });

    // Judged used: +0.5 usefulness, timesHelpful +1. Dedup blocks re-injection.
    expect(updates).toHaveLength(1);
    expect(updates[0]!.id).toBe("node-1");
    expect(updates[0]!.u.usefulnessScore).toBeCloseTo(1.3);
    expect(updates[0]!.u.timesHelpful).toBe(4);
    expect(out2.messages.length).toBe(4);
    // Verdict also lands on the injection_metrics row that injected node-1.
    expect(verdicts).toEqual([{ sid: "ses-judge-use", id: "node-1", used: true }]);
  });

  test("decays usefulness for injections ignored past the grace window", async () => {
    const updates: Array<{ id: string; u: Record<string, unknown> }> = [];
    const verdicts: Array<{ sid: string; id: string; used: boolean }> = [];
    const store = {
      drilldownQuery: async () => [
        {
          node: {
            id: "node-9",
            label: "test:ignored-9",
            content: "Context the agent never touches.",
            type: "note",
            importance: 0.8,
            usefulnessScore: 0.8,
            timesHelpful: 0,
          },
          score: 0.9,
        },
      ],
      getNode: async (id: string) => ({
        id,
        label: "test:ignored-9",
        content: "Context the agent never touches.",
        type: "note",
        importance: 0.8,
        usefulnessScore: 0.8,
        timesHelpful: 0,
      }),
      updateNode: async (id: string, u: Record<string, unknown>) => {
        updates.push({ id, u });
      },
      logInjectionMetrics: async () => {},
      recordInjectionNodeVerdict: async (sid: string, id: string, used: boolean) => {
        verdicts.push({ sid, id, used });
      },
    } as unknown as MemoryStore;
    const config = makeConfig();
    const handler = createMessagesTransformHandler(store, config, { value: "ses-judge-ignore" });
    const transform = handler["messages"]!;

    const makeOutput = (n: number) => ({
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: `unrelated question number ${n} here` }] },
      ],
    });

    await transform({ sessionID: "ses_test", messages: makeOutput(1).messages });
    await transform({ sessionID: "ses_test", messages: makeOutput(2).messages });
    await transform({ sessionID: "ses_test", messages: makeOutput(3).messages });
    expect(updates).toHaveLength(0);

    // 4th turn: 3 turns past injection → gentle decay, judged once.
    await transform({ sessionID: "ses_test", messages: makeOutput(4).messages });
    expect(updates).toHaveLength(1);
    expect(updates[0]!.id).toBe("node-9");
    expect(updates[0]!.u.usefulnessScore).toBeCloseTo(0.55);
    expect(updates[0]!.u.timesHelpful).toBeUndefined();
    expect(verdicts).toEqual([{ sid: "ses-judge-ignore", id: "node-9", used: false }]);
  });

  test("efficiency #6: drilldown cache key normalizes case/whitespace (near-identical re-fires hit)", async () => {
    let searches = 0;
    const store = {
      drilldownQuery: async () => {
        searches += 1;
        return [];
      },
    } as unknown as MemoryStore;
    const handler = createMessagesTransformHandler(store, makeConfig(), { value: "ses-cache-norm" });
    const transform = handler["messages"]!;
    const makeOutput = (text: string) => ({
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text }] },
      ],
    });

    await transform({ sessionID: "ses_cache", messages: makeOutput("Tell me about the deployment pipeline").messages });
    // The hook re-fired with case/whitespace drift → normalized key hits the cache.
    await transform({ sessionID: "ses_cache", messages: makeOutput("  tell me about the   deployment pipeline  ").messages });
    expect(searches).toBe(1);

    // A genuinely different query still misses the cache.
    await transform({ sessionID: "ses_cache", messages: makeOutput("explain the release rollback procedure").messages });
    expect(searches).toBe(2);
  });

  test("efficiency #5: dedup hydration overlaps the drilldown search instead of running after it", async () => {
    const events: string[] = [];
    const store = {
      drilldownQuery: async () => {
        events.push("search-start");
        await new Promise(resolve => setTimeout(resolve, 30));
        events.push("search-end");
        return [];
      },
      getInjectionNodeIds: async () => {
        events.push("hydrate");
        return [];
      },
    } as unknown as MemoryStore;
    const handler = createMessagesTransformHandler(store, makeConfig(), { value: "ses-overlap" });
    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "first message" }] },
        { role: "assistant", parts: [{ type: "text", text: "response" }] },
        { role: "user", parts: [{ type: "text", text: "please retrieve memory context now" }] },
      ],
    };
    await handler["messages"]!({ sessionID: "ses_overlap", messages: output.messages });

    // Serial (old) order = search-end before hydrate; overlapped = hydrate first.
    expect(events.indexOf("hydrate")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("hydrate")).toBeLessThan(events.indexOf("search-end"));
  });
});
