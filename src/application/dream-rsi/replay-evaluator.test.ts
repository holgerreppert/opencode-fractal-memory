import { describe, expect, test } from "bun:test";
import { replaySessionQueries, formatReplayResult, persistBestStrategy, getActiveRerankMode, adaptBeta, selectStrategies, recordHistoryOnPersist, recordSweepOnPersist, getDreamRsiDashboard, shrunkMean, splitF0Vsel, computeWinSet, isReplayableQuery, hygieneAndBudget, computeDataSignature } from "./replay-evaluator";
import type { MemoryStore } from "../../storage/sqlite";
import type { MemoryNode } from "../../domain/ports/MemoryStore";

function makeNode(overrides: Partial<MemoryNode> & { id: string }): MemoryNode {
  return {
    scope: "project",
    label: null,
    content: "",
    summary: null,
    keywords: null,
    level: 0,
    parentIds: null,
    embedding: [0.1, 0.2, 0.3],
    embeddingSegments: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    importance: 0.5,
    accessCount: 1,
    lastAccessed: null,
    type: "fact",
    category: "semantic",
    supertype: "declarative",
    domain: null,
    metadata: null,
    sticky: false,
    ttlDays: null,
    expiresAt: null,
    tags: null,
    source: "manual",
    confidence: 0.5,
    lastVerified: null,
    verificationCount: 0,
    usefulnessScore: 0,
    timesUsed: 0,
    timesHelpful: 0,
    projectName: null,
    derivedFrom: null,
    derivation: null,
    status: "active",
    validFrom: null,
    validUntil: null,
    supersedesId: null,
    contentHash: null,
    subtask: null,
    ...overrides,
  };
}

function makeStoreWithMetrics(
  metrics: Array<{ sessionId: string; queryText?: string; postRerankIds?: string[]; rerankStrategy?: string; injectionUpvotes?: number; injectionDownvotes?: number; taskOutcome?: string }>,
  searchResults: MemoryNode[],
): Partial<MemoryStore> {
  return {
    getInjectionMetrics: async (_limit: number) => metrics.map(m => ({
      id: "m1",
      sessionId: m.sessionId,
      injectedNodeCount: 1,
      injectedTokens: 100,
      injectionMode: "auto_retrieve" as const,
      queryText: m.queryText ?? null,
      preRerankIds: [],
      postRerankIds: m.postRerankIds ?? [],
      rerankScores: [],
      rerankStrategy: m.rerankStrategy ?? null,
      rerankDurationMs: 0,
      injectedNodeTypes: {},
      injectedContent: [],
      injectionUpvotes: m.injectionUpvotes ?? 0,
      injectionDownvotes: m.injectionDownvotes ?? 0,
      effectivenessScore: null,
      taskOutcome: m.taskOutcome ?? null,
      createdAt: Date.now(),
    })),
  } as unknown as MemoryStore;
}

function makeStoreWithSearch(
  metrics: Array<{ sessionId: string; queryText?: string; postRerankIds?: string[]; rerankStrategy?: string; injectionUpvotes?: number; injectionDownvotes?: number; taskOutcome?: string }>,
  searchResults: MemoryNode[],
): Partial<MemoryStore> {
  const store = makeStoreWithMetrics(metrics, searchResults) as Record<string, unknown>;
  store.projectName = "test-proj";
  store.searchByEmbedding = async () => searchResults.map(n => ({ node: n, score: 0.8 }));
  store.drilldownQuery = async () => searchResults.map(n => ({ node: n, relevance: 0.8, path: [n], level: "summary" }));
  return store as unknown as MemoryStore;
}

const embed = async (_text: string) => [0.1, 0.2, 0.3];

describe("replaySessionQueries", () => {
  test("returns empty result when no metrics exist for session", async () => {
    const store = makeStoreWithMetrics([], []) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "nonexistent");
    expect(result.queriesReplayed).toBe(0);
    expect(result.strategies).toHaveLength(0);
  });

  test("returns empty when metrics have no queryText", async () => {
    const store = makeStoreWithMetrics(
      [{ sessionId: "s1" }],
      [],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1");
    expect(result.queriesReplayed).toBe(0);
  });

  test("replays queries and scores strategies", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1");
    expect(result.queriesReplayed).toBe(1);
    expect(result.strategies.length).toBeGreaterThan(0);
    expect(result.bestStrategyId).toBeTruthy();
  });

  test("drilldown baseline overlaps injected nodes (injection pipeline parity)", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0 });
    const drilldown = result.strategies.find(s => s.strategyId === "drilldown");
    expect(drilldown).toBeDefined();
    expect(drilldown!.totalOverlap).toBe(1);
    expect(drilldown!.avgScore).toBeGreaterThan(0.5);
  });

  test("excludes queries with no recorded injected node ids", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query" }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1");
    expect(result.queriesReplayed).toBe(0);
    expect(result.strategies).toHaveLength(0);
  });

  test("positive feedback credits the producing strategy (up to 1.0)", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"], rerankStrategy: "drilldown", injectionUpvotes: 3 }],
      [node1],
    ) as unknown as MemoryStore;
    // shrinkageN0: 0 — this test pins the RAW feedback-term absolutes;
    // calibration is covered in the shrinkage describe below.
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0, shrinkageN0: 0 });
    const drilldown = result.strategies.find(s => s.strategyId === "drilldown")!;
    const keyword = result.strategies.find(s => s.strategyId === "keyword")!;
    expect(drilldown.avgScore).toBeCloseTo(1.0, 5);
    expect(keyword.avgScore).toBeCloseTo(0.8, 5);
    expect(result.bestStrategyId).toBe("drilldown");
  });

  test("negative feedback caps the producer so an overlapping challenger wins", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"], rerankStrategy: "drilldown", injectionDownvotes: 3 }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0, shrinkageN0: 0 });
    const drilldown = result.strategies.find(s => s.strategyId === "drilldown")!;
    const keyword = result.strategies.find(s => s.strategyId === "keyword")!;
    // Self-row: 3 downvotes (fb=-1.5) revoke the producer's agreement
    // entirely (was 0.6 when overlap was still credited tautologically).
    expect(drilldown.avgScore).toBeCloseTo(0.0, 5);
    expect(keyword.avgScore).toBeCloseTo(0.8, 5);
    expect(result.bestStrategyId).not.toBe("drilldown");
  });

  test("neutral self-row keeps the producer's incumbency (agreement stays 1.0)", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"], rerankStrategy: "drilldown" }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0 });
    const drilldown = result.strategies.find(s => s.strategyId === "drilldown")!;
    const keyword = result.strategies.find(s => s.strategyId === "keyword")!;
    // No feedback: the producer keeps full agreement (0.6 + 0.2 = 0.8) and
    // the fully-overlapping challenger ties at 0.8 — no churn without evidence.
    expect(drilldown.avgScore).toBeCloseTo(0.8, 5);
    expect(keyword.avgScore).toBeCloseTo(0.8, 5);
  });

  test("mild negative feedback proportionally revokes the producer's agreement", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"], rerankStrategy: "drilldown", injectionDownvotes: 1 }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0, shrinkageN0: 0 });
    const drilldown = result.strategies.find(s => s.strategyId === "drilldown")!;
    const keyword = result.strategies.find(s => s.strategyId === "keyword")!;
    // fb = -0.5 → producer agreement g = 0.5 → 0.5*0.6 + 0.0 = 0.3;
    // non-producer keyword keeps real overlap (1.0*0.6 + 0.2 = 0.8).
    expect(drilldown.avgScore).toBeCloseTo(0.3, 5);
    expect(keyword.avgScore).toBeCloseTo(0.8, 5);
    expect(result.bestStrategyId).not.toBe("drilldown");
  });

  test("stamped task_outcome shifts the feedback score without votes", async () => {
    const node1 = makeNode({ id: "n1" });
    // Failed session, no explicit votes: outcome term (−0.25) makes the
    // producer's feedback negative → agreement revoked (0.6 → 0.0 credit).
    const failedStore = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"], rerankStrategy: "drilldown", taskOutcome: "failed" }],
      [node1],
    ) as unknown as MemoryStore;
    const failed = await replaySessionQueries(failedStore, embed, "s1", { maxRevisions: 0 });
    const failedProducer = failed.strategies.find(s => s.strategyId === "drilldown")!;
    const failedChallenger = failed.strategies.find(s => s.strategyId === "keyword")!;
    expect(failedProducer.avgScore).toBeLessThan(failedChallenger.avgScore);

    // Successful session, no votes: outcome term (+0.25) keeps the producer
    // credited even with zero explicit feedback.
    const okStore = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"], rerankStrategy: "drilldown", taskOutcome: "success" }],
      [node1],
    ) as unknown as MemoryStore;
    const ok = await replaySessionQueries(okStore, embed, "s1", { maxRevisions: 0 });
    const okProducer = ok.strategies.find(s => s.strategyId === "drilldown")!;
    const okChallenger = ok.strategies.find(s => s.strategyId === "keyword")!;
    expect(okProducer.avgScore).toBeGreaterThanOrEqual(okChallenger.avgScore);
  });

  test("hybrid strategies search the project corpus (projectName parity)", async () => {
    const node1 = makeNode({ id: "n1" });
    let capturedProjectName: string | undefined;
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }],
      [node1],
    ) as Record<string, unknown>;
    store.searchByEmbedding = async (_e: number[], _l: number, opts?: { projectName?: string }) => {
      capturedProjectName = opts?.projectName;
      return [{ node: node1, score: 0.8 }];
    };
    const result = await replaySessionQueries(store as unknown as MemoryStore, embed, "s1", { maxRevisions: 0 });
    expect(result.queriesReplayed).toBe(1);
    expect(capturedProjectName).toBe("test-proj");
  });
});

describe("formatReplayResult", () => {
  test("formats zero replay count", () => {
    const result = formatReplayResult({
      bestStrategyId: "keyword",
      strategies: [],
      queriesReplayed: 0,
      sessionsReplayed: 0,
    });
    expect(result).toContain("No queries to replay");
  });

  test("formats strategy scores", () => {
    const result = formatReplayResult({
      bestStrategyId: "cross-encoder",
      strategies: [
        { strategyId: "keyword", strategyLabel: "keyword", avgScore: 0.5, qualityScore: 0.55, costPenalty: 0, parallelismBonus: 0, queriesTested: 3, totalOverlap: 5, details: [] },
        { strategyId: "cross-encoder", strategyLabel: "cross-encoder", avgScore: 0.8, qualityScore: 0.7, costPenalty: 0.4, parallelismBonus: 0, queriesTested: 3, totalOverlap: 8, details: [] },
      ],
      queriesReplayed: 3,
      sessionsReplayed: 1,
      revision: 1,
      previousScore: 0.6,
    });
    expect(result).toContain("★ BEST");
    expect(result).toContain("cross-encoder");
    expect(result).toContain("Recommendation");
    expect(result).toContain("Revisions: 1/");
    expect(result).toContain("Previous score: 0.600");
    expect(result).toContain("cost=0.40");
    expect(result).toContain("quality=");
  });
});

describe("persistBestStrategy", () => {
  test("skips when no queries replayed", async () => {
    let created = false;
    const store = {
      getNodeByLabel: async () => null,
      createNode: async () => { created = true; return { id: "x" } as MemoryNode; },
      updateNode: async () => {},
    } as unknown as MemoryStore;
    await persistBestStrategy(store, { bestStrategyId: "keyword", strategies: [], queriesReplayed: 0, sessionsReplayed: 0 });
    expect(created).toBe(false);
  });

  test("creates node with winning strategy", async () => {
    const created: string[] = [];
    const store = {
      getNodeByLabel: async () => null,
      createNode: async (node: { label: string }) => { created.push(node.label); return { id: "x" } as MemoryNode; },
      updateNode: async () => {},
    } as unknown as MemoryStore;
    await persistBestStrategy(store, {
      bestStrategyId: "cross-encoder",
      strategies: [{ strategyId: "cross-encoder", strategyLabel: "cross-encoder", avgScore: 0.8, qualityScore: 0.75, costPenalty: 0.1, parallelismBonus: 0, queriesTested: 5, totalOverlap: 10, details: [] }],
      queriesReplayed: 5,
      sessionsReplayed: 1,
      revision: 1,
    });
    expect(created).toContain("dream-rsi:active-strategy");
  });

  function makePersistFixture(existingStrategyId: string, existingScore: number) {
    const updates: Array<{ content?: string; metadata?: Record<string, unknown> }> = [];
    const store = {
      getNodeByLabel: async (_scope: string, label: string) => {
        if (label === "dream-rsi:active-strategy") {
          return {
            id: "node-strategy",
            confidence: 0.7,
            metadata: { strategyId: existingStrategyId, score: existingScore, scoreHistory: [existingScore] },
          };
        }
        return null;
      },
      createNode: async () => ({ id: "created" } as MemoryNode),
      updateNode: async (_id: string, patch: { content?: string; metadata?: Record<string, unknown> }) => {
        updates.push(patch);
      },
    } as unknown as MemoryStore;
    return { store, updates };
  }

  test("hysteresis holds the incumbent when the challenger's win is under switchMargin", async () => {
    const { store, updates } = makePersistFixture("keyword", 0.7);
    await persistBestStrategy(store, {
      bestStrategyId: "drilldown",
      strategies: [
        { strategyId: "drilldown", strategyLabel: "drilldown", avgScore: 0.73, qualityScore: 0.73, costPenalty: 0, parallelismBonus: 0, queriesTested: 5, totalOverlap: 8, details: [] },
        { strategyId: "keyword", strategyLabel: "keyword", avgScore: 0.7, qualityScore: 0.7, costPenalty: 0, parallelismBonus: 0, queriesTested: 5, totalOverlap: 8, details: [] },
      ],
      queriesReplayed: 5,
      sessionsReplayed: 1,
    }, undefined, { switchMargin: 0.05 });
    // 0.73 < 0.70 + 0.05 → keyword keeps the seat; history appends the
    // effective winner's score, not the round winner's.
    expect(updates).toHaveLength(1);
    expect(updates[0]!.metadata!.strategyId).toBe("keyword");
    expect(updates[0]!.metadata!.scoreHistory).toEqual([0.7, 0.7]);
    expect(updates[0]!.content).toContain("keyword");
    expect(updates[0]!.content).not.toContain("(drilldown)");
  });

  test("hysteresis switches when the challenger wins by at least switchMargin", async () => {
    const { store, updates } = makePersistFixture("keyword", 0.7);
    await persistBestStrategy(store, {
      bestStrategyId: "drilldown",
      strategies: [
        { strategyId: "drilldown", strategyLabel: "drilldown", avgScore: 0.8, qualityScore: 0.8, costPenalty: 0, parallelismBonus: 0, queriesTested: 5, totalOverlap: 8, details: [] },
        { strategyId: "keyword", strategyLabel: "keyword", avgScore: 0.7, qualityScore: 0.7, costPenalty: 0, parallelismBonus: 0, queriesTested: 5, totalOverlap: 8, details: [] },
      ],
      queriesReplayed: 5,
      sessionsReplayed: 1,
    }, undefined, { switchMargin: 0.05 });
    // 0.80 >= 0.70 + 0.05 → drilldown takes the seat.
    expect(updates).toHaveLength(1);
    expect(updates[0]!.metadata!.strategyId).toBe("drilldown");
    expect(updates[0]!.metadata!.scoreHistory).toEqual([0.7, 0.8]);
    expect(updates[0]!.content).toContain("drilldown");
  });

  test("switches immediately when the incumbent was not evaluated this round", async () => {
    const { store, updates } = makePersistFixture("cross-encoder", 0.6);
    await persistBestStrategy(store, {
      bestStrategyId: "keyword",
      strategies: [
        { strategyId: "keyword", strategyLabel: "keyword", avgScore: 0.55, qualityScore: 0.55, costPenalty: 0, parallelismBonus: 0, queriesTested: 5, totalOverlap: 8, details: [] },
      ],
      queriesReplayed: 5,
      sessionsReplayed: 1,
    }, undefined, { switchMargin: 0.05 });
    // No fair comparison → the round winner takes the seat.
    expect(updates).toHaveLength(1);
    expect(updates[0]!.metadata!.strategyId).toBe("keyword");
  });
});

describe("getActiveRerankMode", () => {
  test("returns undefined when no strategy node exists", async () => {
    const store = {
      getNodeByLabel: async () => { throw new Error("not found"); },
    } as unknown as MemoryStore;
    expect(await getActiveRerankMode(store)).toBeUndefined();
  });

  test("returns cross-encoder for cross-encoder strategy", async () => {
    const store = {
      getNodeByLabel: async () => ({
        metadata: { strategyId: "cross-encoder", score: 0.8, updatedAt: Date.now() },
      }),
    } as unknown as MemoryStore;
    expect(await getActiveRerankMode(store)).toBe("cross-encoder");
  });

  test("returns keyword for keyword strategy", async () => {
    const store = {
      getNodeByLabel: async () => ({
        metadata: { strategyId: "keyword", score: 0.5, updatedAt: Date.now() },
      }),
    } as unknown as MemoryStore;
    expect(await getActiveRerankMode(store)).toBe("keyword");
  });
});

describe("revision loop", () => {
  test("runs multiple revisions when score improves", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 3 });
    expect(result.revision).toBeGreaterThanOrEqual(0);
    expect(result.queriesReplayed).toBe(1);
    expect(result.strategies.length).toBeGreaterThan(0);
  });

  test("reverts when revision score is worse than previous", async () => {
    const node1 = makeNode({ id: "n1" });
    const storeWithPrevScore = {
      ...makeStoreWithSearch(
        [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }],
        [node1],
      ),
      getNodeByLabel: async () => ({
        metadata: { strategyId: "keyword", score: 9.99, updatedAt: Date.now() },
      }),
    } as unknown as MemoryStore;
    const result = await replaySessionQueries(storeWithPrevScore, embed, "s1", { maxRevisions: 2 });
    expect(result.revision).toBeLessThanOrEqual(1);
    expect(result.outcome).toBe("reverted");
  });

  test("defaults maxRevisions to 2", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1");
    expect(result.revision).toBeGreaterThanOrEqual(0);
  });
});

describe("cost+parallelism scoring", () => {
  test("keyword strategy has zero cost penalty", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0 });
    const keywordStrategy = result.strategies.find(s => s.strategyId === "keyword");
    expect(keywordStrategy).toBeDefined();
    expect(keywordStrategy!.costPenalty).toBe(0);
  });

  test("cross-encoder strategy has non-zero cost penalty", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0 });
    const ceStrategy = result.strategies.find(s => s.strategyId === "cross-encoder");
    expect(ceStrategy).toBeDefined();
    expect(ceStrategy!.costPenalty).toBeGreaterThan(0);
  });

  test("intent strategies have parallelism bonus", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0 });
    const intentStrategy = result.strategies.find(s => s.strategyId === "intent-debug");
    expect(intentStrategy).toBeDefined();
    expect(intentStrategy!.parallelismBonus).toBeGreaterThan(0);
  });

  test("qualityScore is present on all strategies", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0 });
    for (const s of result.strategies) {
      expect(s.qualityScore).toBeGreaterThanOrEqual(0);
    }
  });

  test("costWeight and parallelismWeight affect scoring", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }],
      [node1],
    ) as unknown as MemoryStore;
    const heavyCost = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0, costWeight: 0.5 });
    const lightCost = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0, costWeight: 0.01 });
    const ceHeavy = heavyCost.strategies.find(s => s.strategyId === "cross-encoder")!;
    const ceLight = lightCost.strategies.find(s => s.strategyId === "cross-encoder")!;
    expect(ceHeavy.avgScore).toBeLessThanOrEqual(ceLight.avgScore);
  });
});

describe("adaptBeta", () => {
  test("returns current config when no strategy exists", async () => {
    const store = {
      getNodeByLabel: async () => { throw new Error("not found"); },
    } as unknown as MemoryStore;
    const cfg = { maxRevisions: 2, costWeight: 0.1, parallelismWeight: 0.05 };
    const result = await adaptBeta(store, cfg);
    expect(result.config.costWeight).toBe(0.1);
  });

  test("increases costWeight when scores plateau", async () => {
    const store = {
      getNodeByLabel: async () => ({
        metadata: { strategyId: "keyword", score: 0.5, scoreHistory: [0.3, 0.5, 0.501], updatedAt: Date.now() },
      }),
    } as unknown as MemoryStore;
    const cfg = { maxRevisions: 2, costWeight: 0.1, parallelismWeight: 0.05 };
    const result = await adaptBeta(store, cfg);
    expect(result.config.costWeight).toBeGreaterThan(0.1);
    expect(result.adaptation).toBeDefined();
    expect(result.adaptation!.reason).toBe("plateau");
  });

  test("decreases costWeight when scores decline", async () => {
    const store = {
      getNodeByLabel: async () => ({
        metadata: { strategyId: "keyword", score: 0.5, scoreHistory: [0.8, 0.5], updatedAt: Date.now() },
      }),
    } as unknown as MemoryStore;
    const cfg = { maxRevisions: 2, costWeight: 0.1, parallelismWeight: 0.05 };
    const result = await adaptBeta(store, cfg);
    expect(result.config.costWeight).toBeLessThan(0.1);
    expect(result.adaptation).toBeDefined();
    expect(result.adaptation!.reason).toBe("decline");
  });

  test("clamps costWeight within bounds", async () => {
    const store = {
      getNodeByLabel: async () => ({
        metadata: { strategyId: "keyword", score: 0.5, scoreHistory: [0.5, 0.5, 0.5, 0.5, 0.5], updatedAt: Date.now() },
      }),
    } as unknown as MemoryStore;
    const cfg = { maxRevisions: 2, costWeight: 0.29, parallelismWeight: 0.05 };
    const result = await adaptBeta(store, cfg);
    expect(result.config.costWeight).toBeLessThanOrEqual(0.3);
  });

  test("no adaptation when scores are improving", async () => {
    const store = {
      getNodeByLabel: async () => ({
        metadata: { strategyId: "keyword", score: 0.5, scoreHistory: [0.3, 0.5], updatedAt: Date.now() },
      }),
    } as unknown as MemoryStore;
    const cfg = { maxRevisions: 2, costWeight: 0.1, parallelismWeight: 0.05 };
    const result = await adaptBeta(store, cfg);
    expect(result.config.costWeight).toBe(0.1);
    expect(result.adaptation).toBeUndefined();
  });
});

describe("selectStrategies", () => {
  test("returns all strategies when no history", () => {
    const result = selectStrategies([]);
    expect(result.length).toBe(6);
  });

  test("returns all strategies when high variance", () => {
    const result = selectStrategies([0.1, 0.5, 0.9]);
    expect(result.length).toBe(6);
  });

  test("returns subset when converging", () => {
    const result = selectStrategies([0.5, 0.5, 0.51, 0.52]);
    expect(result.length).toBe(4);
    expect(result.map(s => s.id)).toContain("drilldown");
  });
});

describe("sessionsReplayed", () => {
  test("returns sessionsReplayed from replay", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0 });
    expect(result.sessionsReplayed).toBeGreaterThanOrEqual(1);
  });
});

describe("run event persistence", () => {
  function makeHistoryFixture(existingMeta: Record<string, unknown> | null) {
    const created: Array<{ label?: string; metadata?: Record<string, unknown> }> = [];
    const updates: Array<{ metadata?: Record<string, unknown> }> = [];
    const store = {
      getNodeByLabel: async (_scope: string, label: string) => {
        if (label === "dream-rsi:strategy-history" && existingMeta) {
          return { id: "node-history", metadata: existingMeta };
        }
        return null;
      },
      createNode: async (input: { label?: string; metadata?: Record<string, unknown> }) => {
        created.push(input);
        return { id: "created" } as MemoryNode;
      },
      updateNode: async (_id: string, patch: { metadata?: Record<string, unknown> }) => {
        updates.push(patch);
      },
    } as unknown as MemoryStore;
    return { store, created, updates };
  }

  test("recordHistoryOnPersist appends a replay run event with the full strategy breakdown", async () => {
    const { store, created } = makeHistoryFixture(null);
    await recordHistoryOnPersist(store, "keyword", 0.7, {
      bestStrategyId: "drilldown",
      strategies: [
        { strategyId: "drilldown", strategyLabel: "drilldown", avgScore: 0.8, qualityScore: 0.8, costPenalty: 0, parallelismBonus: 0, queriesTested: 5, totalOverlap: 8, details: [{ query: "q", score: 1, overlapCount: 1, retrievedCount: 3 }] },
        { strategyId: "keyword", strategyLabel: "keyword", avgScore: 0.7, qualityScore: 0.7, costPenalty: 0, parallelismBonus: 0, queriesTested: 5, totalOverlap: 8, details: [] },
      ],
      queriesReplayed: 5,
      sessionsReplayed: 1,
      revision: 1,
      outcome: "reverted",
    });
    expect(created).toHaveLength(1);
    const meta = created[0]!.metadata!;
    const runs = meta.runs as Array<Record<string, unknown>>;
    expect(runs).toHaveLength(1);
    expect(runs[0]!.kind).toBe("replay");
    expect(runs[0]!.outcome).toBe("reverted");
    expect(runs[0]!.bestStrategyId).toBe("drilldown");
    expect(runs[0]!.score).toBe(0.8);
    expect(runs[0]!.previousScore).toBe(0.7);
    expect(runs[0]!.revision).toBe(1);
    const strategies = runs[0]!.strategies as Array<Record<string, unknown>>;
    expect(strategies).toHaveLength(2);
    expect(strategies[0]!.strategyId).toBe("drilldown");
    // Per-query details must be stripped — they would bloat metadata.
    expect(strategies[0]!.details).toBeUndefined();
    // The switch (keyword → drilldown) rides along in the same append.
    expect((meta.switches as unknown[])).toHaveLength(1);
    expect((meta.trends as unknown[])).toHaveLength(1);
  });

  test("recordHistoryOnPersist keeps prior runs and trims to 50", async () => {
    const priorRuns = Array.from({ length: 50 }, (_, i) => ({ timestamp: i, kind: "replay" }));
    const { store, updates } = makeHistoryFixture({ runs: priorRuns });
    await recordHistoryOnPersist(store, undefined, undefined, {
      bestStrategyId: "keyword",
      strategies: [{ strategyId: "keyword", strategyLabel: "keyword", avgScore: 0.5, qualityScore: 0.5, costPenalty: 0, parallelismBonus: 0, queriesTested: 1, totalOverlap: 1, details: [] }],
      queriesReplayed: 1,
      sessionsReplayed: 1,
    });
    expect(updates).toHaveLength(1);
    const runs = updates[0]!.metadata!.runs as unknown[];
    expect(runs).toHaveLength(50);
  });

  test("recordSweepOnPersist records sweep events with counts", async () => {
    const { store, created } = makeHistoryFixture(null);
    await recordSweepOnPersist(store, { promoted: 3, demoted: 1, superseded: 2 });
    expect(created).toHaveLength(1);
    const runs = created[0]!.metadata!.runs as Array<Record<string, unknown>>;
    expect(runs).toHaveLength(1);
    expect(runs[0]!.kind).toBe("sweep");
    expect(runs[0]!.promoted).toBe(3);
    expect(runs[0]!.demoted).toBe(1);
    expect(runs[0]!.superseded).toBe(2);
  });

  test("recordSweepOnPersist skips no-op sweeps", async () => {
    const { store, created, updates } = makeHistoryFixture(null);
    await recordSweepOnPersist(store, { promoted: 0, demoted: 0, superseded: 0 });
    expect(created).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });
});

describe("getDreamRsiDashboard", () => {
  const historyMeta = {
    switches: [],
    trends: [{ timestamp: 1, strategyId: "drilldown", score: 0.789, queriesReplayed: 10, sessionsReplayed: 2 }],
    adaptations: [],
    runs: [
      { timestamp: 2, kind: "replay", outcome: "reverted", bestStrategyId: "drilldown", score: 0.789, previousScore: 0.79, revision: 1, queriesReplayed: 10, sessionsReplayed: 2, strategies: [{ strategyId: "drilldown", avgScore: 0.789 }] },
      { timestamp: 1, kind: "sweep", promoted: 1, demoted: 0, superseded: 0 },
    ],
  };

  test("returns run events and real injection feedback stats", async () => {
    const store = {
      getNodeByLabel: async (_scope: string, label: string) => {
        if (label === "dream-rsi:active-strategy") {
          return { metadata: { strategyId: "drilldown", score: 0.789, scoreHistory: [0.789], queriesReplayed: 10, sessionsReplayed: 2, updatedAt: 42 } };
        }
        if (label === "dream-rsi:strategy-history") return { metadata: historyMeta };
        return null;
      },
      getInjectionFeedbackByStrategy: async () => [
        { strategy: "drilldown", count: 676, upvotes: 316, downvotes: 780, avgEffectiveness: 0.4 },
        { strategy: "(unrecorded)", count: 12303, upvotes: 9, downvotes: 24, avgEffectiveness: 0 },
      ],
    } as unknown as MemoryStore;
    const data = await getDreamRsiDashboard(store);
    expect(data.activeStrategy?.strategyId).toBe("drilldown");
    expect(data.history.runs).toHaveLength(2);
    expect(data.history.runs[0]!.kind).toBe("replay");
    expect(data.history.runs[0]!.outcome).toBe("reverted");
    expect(data.history.runs[1]!.kind).toBe("sweep");
    expect(data.injectionStats).toHaveLength(2);
    expect(data.injectionStats[0]!.upvotes).toBe(316);
    expect(data.injectionStats[1]!.strategy).toBe("(unrecorded)");
  });

  test("degrades gracefully when the store has no feedback stats", async () => {
    const store = {
      getNodeByLabel: async (_scope: string, label: string) => {
        if (label === "dream-rsi:strategy-history") return { metadata: historyMeta };
        throw new Error("not found");
      },
    } as unknown as MemoryStore;
    const data = await getDreamRsiDashboard(store);
    expect(data.activeStrategy).toBeNull();
    expect(data.history.runs).toHaveLength(2);
    expect(data.injectionStats).toEqual([]);
  });
});

// ---- Shrinkage (HarnessKG Eq. 3, 2026-12-17) ----

describe("shrunkMean", () => {
  test("n0=0 returns the raw mean", () => {
    expect(shrunkMean(6, 4, 0.9, 0)).toBe(1.5);
  });

  test("pulls a 1-sample mean toward the population mean", () => {
    // (1.0·1 + 8·0.5) / (1 + 8) = 0.555… — a 1-vote fluke of 1.0 becomes ~0.56
    const v = shrunkMean(1.0, 1, 0.5, 8);
    expect(v).toBeGreaterThan(0.5);
    expect(v).toBeLessThan(1.0);
    expect(v).toBeCloseTo(0.5556, 3);
  });

  test("no data returns the population prior", () => {
    expect(shrunkMean(0, 0, 0.7, 8)).toBe(0.7);
  });

  test("equal n preserves ordering (affine map)", () => {
    const muBar = 0.7;
    const a = shrunkMean(0.9 * 10, 10, muBar, 8);
    const b = shrunkMean(0.5 * 10, 10, muBar, 8);
    expect(a).toBeGreaterThan(b);
    // and both move toward muBar
    expect(a).toBeLessThan(0.9);
    expect(b).toBeGreaterThan(0.5);
  });

  test("a high-n mean barely moves, a low-n mean moves a lot", () => {
    const muBar = 0.5;
    const lowN = shrunkMean(1.0, 1, muBar, 8);
    const highN = shrunkMean(1.0 * 50, 50, muBar, 8); // sum = mean·n
    expect(1.0 - highN).toBeLessThan(1.0 - lowN);
  });
});

describe("shrinkage in replaySessionQueries", () => {
  test("shrinks quality toward the population mean but preserves ranking", async () => {
    const node1 = makeNode({ id: "n1" });
    const metrics = [
      { sessionId: "s1", queryText: "test query one", postRerankIds: ["n1"], rerankStrategy: "keyword", injectionUpvotes: 3 },
      { sessionId: "s1", queryText: "test query two", postRerankIds: ["n1"], injectionDownvotes: 1 },
    ];
    const make = () => makeStoreWithSearch(metrics, [node1]) as unknown as MemoryStore;

    const raw = await replaySessionQueries(make(), embed, "s1", { maxRevisions: 0, shrinkageN0: 0 });
    const shrunk = await replaySessionQueries(make(), embed, "s1", { maxRevisions: 0, shrinkageN0: 8 });

    // Same items for every candidate → equal n → ordering must be preserved.
    expect(shrunk.bestStrategyId).toBe(raw.bestStrategyId);

    // Every quality mean moved toward the raw population mean (never away).
    const muBar = raw.strategies.reduce((s, x) => s + x.qualityScore, 0) / raw.strategies.length;
    for (const rs of shrunk.strategies) {
      const rr = raw.strategies.find(x => x.strategyId === rs.strategyId)!;
      expect(Math.abs(rs.qualityScore - muBar)).toBeLessThanOrEqual(Math.abs(rr.qualityScore - muBar) + 1e-9);
      expect(Number.isFinite(rs.avgScore)).toBe(true);
    }
    // At least one strategy with a non-zero distance actually shrank (n0>0).
    const anyMoved = shrunk.strategies.some(rs => {
      const rr = raw.strategies.find(x => x.strategyId === rs.strategyId)!;
      return Math.abs(rr.qualityScore - muBar) > 1e-9 && Math.abs(rs.qualityScore - muBar) < Math.abs(rr.qualityScore - muBar) - 1e-9;
    });
    expect(anyMoved).toBe(true);
  });

  test("shrinkageN0=0 keeps raw scores (off switch)", async () => {
    const node1 = makeNode({ id: "n1" });
    const metrics = [{ sessionId: "s1", queryText: "test query", postRerankIds: ["n1"] }];
    const make = () => makeStoreWithSearch(metrics, [node1]) as unknown as MemoryStore;
    const off1 = await replaySessionQueries(make(), embed, "s1", { maxRevisions: 0, shrinkageN0: 0 });
    const off2 = await replaySessionQueries(make(), embed, "s1", { maxRevisions: 0 });
    for (const a of off1.strategies) {
      const b = off2.strategies.find(x => x.strategyId === a.strategyId)!;
      // Default config (n0=8) with all-equal feedback still differs from raw only
      // when means differ; here all strategies share identical feedback, so the
      // values must match exactly.
      expect(b.qualityScore).toBeCloseTo(a.qualityScore, 9);
    }
  });
});

describe("dashboard shrinkage", () => {
  test("a 1-vote fluke no longer displays above a 12-vote proven strategy", async () => {
    const store = {
      getNodeByLabel: async () => { throw new Error("none"); },
      getInjectionFeedbackByStrategy: async () => [
        { strategy: "fluke", count: 1, upvotes: 1, downvotes: 0, avgEffectiveness: 1.0, successes: 1, failures: 0 },
        { strategy: "proven", count: 12, upvotes: 9, downvotes: 3, avgEffectiveness: 0.5, successes: 8, failures: 4 },
      ],
    } as unknown as MemoryStore;
    const data = await getDreamRsiDashboard(store);
    const fluke = data.injectionStats.find(s => s.strategy === "fluke")!;
    const proven = data.injectionStats.find(s => s.strategy === "proven")!;
    // Raw: fluke 1.0 > proven 0.5. Shrunk (muBar weighted = 7/13 ≈ 0.538):
    // fluke → (1 + 8·0.538)/9 ≈ 0.59, proven → (6 + 8·0.538)/20 ≈ 0.515.
    expect(fluke.avgEffectiveness).toBeLessThan(1.0);
    expect(fluke.avgEffectiveness).toBeGreaterThan(0.5);
    expect(proven.avgEffectiveness).toBeGreaterThan(0.5);
    expect(proven.avgEffectiveness).toBeLessThan(0.6);
    // Fluke still ranks above proven (its raw mean IS higher) but by a sliver,
    // not by 0.5 — the display gap collapses from 0.50 to <0.1.
    expect(fluke.avgEffectiveness - proven.avgEffectiveness).toBeLessThan(0.1);
  });
});

// ---- F0/Vsel leakage split (HarnessKG) ----

describe("splitF0Vsel", () => {
  const texts = Array.from({ length: 12 }, (_, i) => `fold probe query ${i} topic ${i * 7}`);
  const qs = texts.map(t => ({ queryText: t }));

  test("is deterministic and independent of input order", () => {
    const a = splitF0Vsel(qs);
    const b = splitF0Vsel([...qs].reverse());
    expect(a.active).toBe(true);
    expect(new Set(a.f0.map(q => q.queryText))).toEqual(new Set(b.f0.map(q => q.queryText)));
    expect(new Set(a.vsel.map(q => q.queryText))).toEqual(new Set(b.vsel.map(q => q.queryText)));
  });

  test("folds are disjoint and cover every query", () => {
    const { f0, vsel, active } = splitF0Vsel(qs);
    expect(active).toBe(true);
    expect(f0.length + vsel.length).toBe(qs.length);
    const f0Set = new Set(f0.map(q => q.queryText));
    for (const q of vsel) expect(f0Set.has(q.queryText)).toBe(false);
  });

  test("inactive when a fold would be too small — fallback returns everything as F0", () => {
    // 3 queries can't put ≥2 in both folds → no data sacrificed to Vsel.
    const three = splitF0Vsel(qs.slice(0, 3));
    expect(three.active).toBe(false);
    expect(three.f0).toHaveLength(3);
    expect(three.vsel).toHaveLength(0);

    const two = splitF0Vsel(qs.slice(0, 2));
    expect(two.active).toBe(false);
    expect(two.f0).toHaveLength(2);
    expect(two.vsel).toHaveLength(0);
  });
});

describe("F0/Vsel holdout selection", () => {
  const texts = Array.from({ length: 8 }, (_, i) => `replay fold probe ${i} seed ${i * 13}`);

  /** F0 rows were produced by one strategy, Vsel rows by another — so the
   * ranking fold and the selection fold disagree about who the winner is. */
  function makeFoldStore() {
    const folds = splitF0Vsel(texts.map(t => ({ queryText: t })));
    // Overturn requires the Vsel producer to reach F0's top-2. F0's #2 is
    // intent-debug while its cost penalty is tiny (few F0 queries) and
    // drilldown (cost 0, overlap 0.8) once the penalty grows past the
    // 0.0075 intent bonus — pick the producer accordingly so every active
    // split (2..6 queries per fold) flips the seat.
    const vselProducer = folds.f0.length <= 4 ? "intent-debug" : "drilldown";
    const metrics = [
      ...folds.f0.map(t => ({
        sessionId: "s1", queryText: t.queryText, postRerankIds: ["n1"],
        rerankStrategy: "keyword", injectionUpvotes: 3,
      })),
      ...folds.vsel.map(t => ({
        sessionId: "s1", queryText: t.queryText, postRerankIds: ["n1"],
        rerankStrategy: vselProducer, injectionUpvotes: 3,
      })),
    ];
    return {
      store: makeStoreWithSearch(metrics, [makeNode({ id: "n1" })]) as unknown as MemoryStore,
      folds,
      vselProducer,
    };
  }

  test("Vsel overturns a lucky F0 #1 and the reported score is held-out", async () => {
    const { store, folds, vselProducer } = makeFoldStore();
    expect(folds.active).toBe(true);

    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0 });

    // F0 proposes keyword (its rows) as rank #1…
    expect(result.strategies[0]!.strategyId).toBe("keyword");
    // …Vsel disposes: the held-out producer among the F0 top-2 takes the seat.
    expect(result.bestStrategyId).toBe(vselProducer);
    expect(result.bestStrategyId).not.toBe(result.strategies[0]!.strategyId);

    // Reported score is held-out: winner tested on the Vsel fold only.
    const winner = result.strategies.find(s => s.strategyId === result.bestStrategyId)!;
    expect(winner.queriesTested).toBe(folds.vsel.length);
    expect(winner.queriesTested).toBeLessThan(texts.length);

    // The F0 rank leader also carries its held-out score (same query set
    // for every candidate — persistBestStrategy's margin compare stays fair).
    expect(result.strategies[0]!.queriesTested).toBe(folds.vsel.length);
  });

  test("kill-switch: holdoutSplit:false ranks and reports on everything", async () => {
    const { store } = makeFoldStore();
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0, holdoutSplit: false });

    // No fold: every candidate was scored on the full session set.
    for (const s of result.strategies) expect(s.queriesTested).toBe(texts.length);
    expect(result.bestStrategyId).toBe(result.strategies[0]!.strategyId);
  });

  test("small sessions (split inactive) keep pre-split behavior", async () => {
    const node1 = makeNode({ id: "n1" });
    const store = makeStoreWithSearch(
      [{ sessionId: "s1", queryText: "tiny session", postRerankIds: ["n1"], rerankStrategy: "keyword", injectionUpvotes: 3 }],
      [node1],
    ) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0 });
    expect(result.bestStrategyId).toBe("keyword");
    expect(result.strategies[0]!.queriesTested).toBe(1);
  });
});

// ---- Win-set archive (HarnessKG) ----

describe("computeWinSet", () => {
  const mk = (strategyId: string, scores: number[]): {
    strategyId: string; strategyLabel: string; avgScore: number; qualityScore: number;
    costPenalty: number; parallelismBonus: number; queriesTested: number; totalOverlap: number;
    details: Array<{ query: string; score: number; overlapCount: number; retrievedCount: number }>;
  } => ({
    strategyId, strategyLabel: strategyId,
    avgScore: scores.reduce((a, b) => a + b, 0) / scores.length,
    qualityScore: scores.reduce((a, b) => a + b, 0) / scores.length,
    costPenalty: 0, parallelismBonus: 0, queriesTested: scores.length, totalOverlap: 0,
    details: scores.map((score, i) => ({ query: `q${i}`, score, overlapCount: 1, retrievedCount: 5 })),
  });

  test("a strategy uniquely topping a query joins the win-set even with a bad average", () => {
    // A is best on q0 (0.9) but terrible elsewhere; B is second everywhere
    // with a much better mean. A must still be archived — it owns q0.
    // (B owns q1/q2 outright, so both are in the win-set.)
    const a = mk("a", [0.9, 0.1, 0.1]);
    const b = mk("b", [0.5, 0.5, 0.5]);
    const win = computeWinSet([a, b]);
    expect(win).toEqual(new Set(["a", "b"]));
    expect(win.has("a")).toBe(true); // the bad-average specialist survives
  });

  test("ties top nothing — a shared win is not unique", () => {
    const a = mk("a", [0.9, 0.2]);
    const b = mk("b", [0.9, 0.8]);
    // q0: tie → nobody; q1: b unique → only b.
    expect(computeWinSet([a, b])).toEqual(new Set(["b"]));
    // All-tie case: empty win-set.
    expect(computeWinSet([mk("a", [0.5]), mk("b", [0.5])])).toEqual(new Set());
  });

  test("the overall average winner is NOT automatically in the win-set", () => {
    // c wins every query on average but never uniquely tops any of them
    // (each query is topped by a different specialist).
    const c = mk("c", [0.7, 0.7]);
    const s1 = mk("s1", [0.9, 0.4]);
    const s2 = mk("s2", [0.4, 0.9]);
    const win = computeWinSet([c, s1, s2]);
    expect(win).toEqual(new Set(["s1", "s2"]));
    expect(win.has("c")).toBe(false);
  });

  test("empty scores → empty win-set", () => {
    expect(computeWinSet([])).toEqual(new Set());
  });
});

describe("selectStrategies win-set retention", () => {
  test("a converging score history prunes intent-edit — unless it is archived", () => {
    const history = [0.5, 0.52, 0.51]; // spread ≤ 0.1 → exploit subset
    const pruned = selectStrategies(history);
    expect(pruned.some(s => s.id === "intent-edit")).toBe(false);

    const withArchive = selectStrategies(history, [{ strategyId: "intent-edit", uniqueWins: 2 }]);
    expect(withArchive.some(s => s.id === "intent-edit")).toBe(true);
    // No duplicates: the archived strategy appears exactly once.
    expect(withArchive.filter(s => s.id === "intent-edit")).toHaveLength(1);
    // Core members are still there.
    expect(withArchive.some(s => s.id === "keyword")).toBe(true);
  });

  test("zero-win archive entries are ignored (uniqueWins > 0 gate)", () => {
    const history = [0.5, 0.52, 0.51];
    const withZero = selectStrategies(history, [{ strategyId: "intent-edit", uniqueWins: 0 }]);
    expect(withZero.some(s => s.id === "intent-edit")).toBe(false);
  });

  test("wide-spread history keeps the full set regardless of archive", () => {
    const history = [0.2, 0.9];
    expect(selectStrategies(history, [{ strategyId: "intent-edit", uniqueWins: 1 }])).toHaveLength(6);
  });
});

describe("win-set in replay + persist", () => {
  test("replay reports the win-set and persist archives it in metadata", async () => {
    // Two queries, each produced (upvoted) by a different strategy → each
    // producer uniquely tops its own query → both land in the win-set.
    // q-beta uses drilldown (no rerankMode siblings): a cross-encoder row
    // would also credit intent-debug/read/edit (producedByStrategy family
    // match) and tie away the uniqueness.
    const node1 = makeNode({ id: "n1" });
    const metrics = [
      { sessionId: "s1", queryText: "q-alpha", postRerankIds: ["n1"], rerankStrategy: "keyword", injectionUpvotes: 3 },
      { sessionId: "s1", queryText: "q-beta", postRerankIds: ["n1"], rerankStrategy: "drilldown", injectionUpvotes: 3 },
    ];
    const store = makeStoreWithSearch(metrics, [node1]) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0 });

    expect(result.winSet).toBeDefined();
    const ids = result.winSet!.map(w => w.strategyId);
    expect(ids).toContain("keyword");
    expect(ids).toContain("drilldown");
    // Every entry carries a positive unique-win count.
    for (const w of result.winSet!) expect(w.uniqueWins).toBeGreaterThan(0);

    // Persist writes winSet into the node metadata and the content block.
    const updates: Array<{ content?: string; metadata?: Record<string, unknown> }> = [];
    const persistStore = {
      getNodeByLabel: async () => ({ id: "n", confidence: 0.5, metadata: { strategyId: "keyword", score: 0.8, scoreHistory: [0.8] } }),
      updateNode: async (_id: string, patch: { content?: string; metadata?: Record<string, unknown> }) => { updates.push(patch); },
      createNode: async () => ({ id: "x" } as MemoryNode),
    } as unknown as MemoryStore;
    await persistBestStrategy(persistStore, result);
    // recordHistoryOnPersist appends a second update (trend/history node) —
    // pick the active-strategy patch by its win-set content marker.
    const stratUpdate = updates.find(u => u.content?.includes("**Win set:**"));
    expect(stratUpdate).toBeDefined();
    const meta = stratUpdate!.metadata!.winSet as string[];
    expect(meta).toContain("keyword");
    expect(meta).toContain("drilldown");
    expect(stratUpdate!.content).toContain("◆");
  });

  test("next round keeps a pruned-but-archived specialist in the pool", async () => {
    const node1 = makeNode({ id: "n1" });
    const metrics = [
      { sessionId: "s1", queryText: "q-gamma", postRerankIds: ["n1"], rerankStrategy: "keyword", injectionUpvotes: 3 },
    ];
    // Tight score history (≤ 0.1 spread) → exploit subset, but the archived
    // win-set member (intent-read) must survive the prune.
    const store = {
      ...makeStoreWithSearch(metrics, [node1]),
      getNodeByLabel: async () => ({
        id: "n",
        confidence: 0.5,
        metadata: { strategyId: "keyword", score: 0.8, scoreHistory: [0.8, 0.81, 0.8], winSet: ["intent-read"] },
      }),
    } as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0 });
    expect(result.strategies.some(s => s.strategyId === "intent-read")).toBe(true);
  });
});

describe("query hygiene (cost discipline 2026-12-18)", () => {
  test("isReplayableQuery rejects machine receipts, keeps user text", () => {
    expect(isReplayableQuery("how do I fix this failing test")).toBe(true);
    expect(isReplayableQuery("  implement the replay budget")).toBe(true);
    expect(isReplayableQuery("▣ archivecontext(…) pruned 3 messages")).toBe(false);
    expect(isReplayableQuery("📦 Archived 3 entries — recoverable")).toBe(false);
    expect(isReplayableQuery("# Also in code graph: foo (Function)")).toBe(false);
    expect(isReplayableQuery("[memory-plugin:compression] rewritten")).toBe(false);
    expect(isReplayableQuery("<conversation-checkpoint>")).toBe(false);
  });

  test("hygieneAndBudget filters receipts, dedupes, preserves order, caps", () => {
    const qs = [
      { queryText: "dup query" },
      { queryText: "▣ junk receipt" },
      { queryText: "dup query" },
      { queryText: "second query" },
      { queryText: "third query" },
    ];
    expect(hygieneAndBudget(qs, 10).map(q => q.queryText)).toEqual(["dup query", "second query", "third query"]);
    expect(hygieneAndBudget(qs, 2).map(q => q.queryText)).toEqual(["dup query", "second query"]);
  });

  test("replaySessionQueries caps the session query set at maxQueries", async () => {
    const node1 = makeNode({ id: "n1" });
    const metrics = [1, 2, 3, 4, 5].map(i => ({
      sessionId: "s1",
      queryText: `unique question number ${i}`,
      postRerankIds: ["n1"],
      rerankStrategy: "keyword",
    }));
    const store = makeStoreWithSearch(metrics, [node1]) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0, maxQueries: 2 });
    expect(result.queriesReplayed).toBe(2);
  });

  test("duplicate queryText rows are replayed once", async () => {
    const node1 = makeNode({ id: "n1" });
    const metrics = [
      { sessionId: "s1", queryText: "same question", postRerankIds: ["n1"], rerankStrategy: "keyword" },
      { sessionId: "s1", queryText: "same question", postRerankIds: ["n1"], rerankStrategy: "cross-encoder" },
      { sessionId: "s1", queryText: "another question", postRerankIds: ["n1"], rerankStrategy: "keyword" },
    ];
    const store = makeStoreWithSearch(metrics, [node1]) as unknown as MemoryStore;
    const result = await replaySessionQueries(store, embed, "s1", { maxRevisions: 0 });
    expect(result.queriesReplayed).toBe(2);
  });
});

describe("delta trigger (cost discipline 2026-12-18)", () => {
  const metrics = [
    { sessionId: "s1", queryText: "stable query alpha", postRerankIds: ["n1"], rerankStrategy: "keyword" },
    { sessionId: "s1", queryText: "stable query beta", postRerankIds: ["n1"], rerankStrategy: "drilldown" },
  ];
  const node1 = makeNode({ id: "n1" });

  test("signature is deterministic for identical inputs and sensitive to changes", () => {
    const q = [{ queryText: "a", originalStrategy: "keyword", injectedNodeIds: ["n1"], feedbackScore: 1 }];
    const other = new Map<string, typeof q>();
    const sig1 = computeDataSignature(q, other);
    const sig2 = computeDataSignature(q, new Map());
    expect(sig1).toBe(sig2);
    // A new vote changes the signature.
    const voted = [{ ...q[0]!, feedbackScore: 2 }];
    expect(computeDataSignature(voted, other)).not.toBe(sig1);
    // A new injected id changes the signature.
    const reRanked = [{ ...q[0]!, injectedNodeIds: ["n1", "n2"] }];
    expect(computeDataSignature(reRanked, other)).not.toBe(sig1);
    // A new query changes the signature.
    const grown = [...q, { queryText: "b", originalStrategy: "keyword", injectedNodeIds: ["n1"], feedbackScore: 0 }];
    expect(computeDataSignature(grown, other)).not.toBe(sig1);
  });

  test("skips the round when nothing changed since the persisted signature", async () => {
    // Round 1: no persisted signature → runs and produces one.
    const store1 = makeStoreWithSearch(metrics, [node1]) as unknown as MemoryStore;
    const round1 = await replaySessionQueries(store1, embed, "s1", { maxRevisions: 0 });
    expect(round1.skipped).toBeUndefined();
    expect(round1.dataSignature).toBeTruthy();

    // Round 2: same inputs + the persisted signature → skipped.
    const store2 = makeStoreWithSearch(metrics, [node1]) as unknown as MemoryStore;
    (store2 as unknown as Record<string, unknown>).getNodeByLabel = async (_scope: string, label: string) =>
      label === "dream-rsi:active-strategy"
        ? { id: "node-strategy", confidence: 0.7, metadata: { dataSignature: round1.dataSignature } }
        : null;
    const round2 = await replaySessionQueries(store2, embed, "s1", { maxRevisions: 0 });
    expect(round2.skipped).toBe("no-new-data");
    expect(round2.dataSignature).toBe(round1.dataSignature);
    expect(round2.strategies).toHaveLength(0);
    expect(formatReplayResult(round2)).toContain("skipped");

    // Round 3: a new metric row arrives → signature changes → replay runs.
    const fresh = [...metrics, { sessionId: "s1", queryText: "brand new gamma", postRerankIds: ["n1"], rerankStrategy: "keyword" }];
    const store3 = makeStoreWithSearch(fresh, [node1]) as unknown as MemoryStore;
    (store3 as unknown as Record<string, unknown>).getNodeByLabel = async (_scope: string, label: string) =>
      label === "dream-rsi:active-strategy"
        ? { id: "node-strategy", confidence: 0.7, metadata: { dataSignature: round1.dataSignature } }
        : null;
    const round3 = await replaySessionQueries(store3, embed, "s1", { maxRevisions: 0 });
    expect(round3.skipped).toBeUndefined();
    expect(round3.dataSignature).not.toBe(round1.dataSignature);
  });

  test("persistBestStrategy writes dataSignature into the node metadata", async () => {
    let createdMeta: Record<string, unknown> | undefined;
    const store = {
      getNodeByLabel: async () => null,
      createNode: async (node: { label?: string; metadata?: Record<string, unknown> }) => {
        if (node.label === "dream-rsi:active-strategy") createdMeta = node.metadata;
        return { id: "x" } as MemoryNode;
      },
      updateNode: async () => {},
    } as unknown as MemoryStore;
    await persistBestStrategy(store, {
      bestStrategyId: "keyword",
      strategies: [{ strategyId: "keyword", strategyLabel: "keyword", avgScore: 0.8, qualityScore: 0.8, costPenalty: 0, parallelismBonus: 0, queriesTested: 2, totalOverlap: 4, details: [] }],
      queriesReplayed: 2,
      sessionsReplayed: 1,
      dataSignature: "sig-abc123",
    });
    expect(createdMeta?.dataSignature).toBe("sig-abc123");
  });
});
