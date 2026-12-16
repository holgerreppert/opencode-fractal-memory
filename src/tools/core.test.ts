import { MemoryRate, MemoryGet } from "./core";
import type { MemoryStore } from "../storage/sqlite";
import { describe, it, expect } from "@jest/globals";

function makeNode(overrides: Record<string, unknown> = {}) {
  return {
    id: "node-1",
    scope: "project",
    label: "test:node-1",
    content: "Test content.",
    summary: null,
    level: 0,
    parentIds: null,
    embedding: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    importance: 0.5,
    accessCount: 7,
    lastAccessed: null,
    type: "note",
    domain: null,
    metadata: null,
    sticky: false,
    confidence: 0,
    lastVerified: null,
    usefulnessScore: 1.2,
    timesUsed: 3,
    timesHelpful: 1,
    ...overrides,
  };
}

function makeStore(node: Record<string, unknown>, captured: Array<{ id: string; u: Record<string, unknown> }>) {
  return {
    async getNode() { return node; },
    async getNodeByLabel() { return node; },
    async updateNode(id: string, u: Record<string, unknown>) { captured.push({ id, u }); },
    async logToolCall() { /* empty */ },
  } as unknown as MemoryStore;
}

describe("MemoryRate downvote", () => {
  it("helpful=false decrements usefulness by 0.5", async () => {
    const captured: Array<{ id: string; u: Record<string, unknown> }> = [];
    const tool = MemoryRate(makeStore(makeNode(), captured));
    const result = await tool.execute({ label: "test:node-1", helpful: false });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.u.usefulnessScore).toBeCloseTo(0.7);
    expect(result).toContain("downvoted");
  });

  it("helpful=false floors at 0", async () => {
    const captured: Array<{ id: string; u: Record<string, unknown> }> = [];
    const tool = MemoryRate(makeStore(makeNode({ usefulnessScore: 0.2 }), captured));
    await tool.execute({ label: "test:node-1", helpful: false });
    expect(captured[0]!.u.usefulnessScore).toBe(0);
  });

  it("explicit usefulness_score wins over the vote", async () => {
    const captured: Array<{ id: string; u: Record<string, unknown> }> = [];
    const tool = MemoryRate(makeStore(makeNode(), captured));
    await tool.execute({ label: "test:node-1", helpful: false, usefulness_score: 4 });
    expect(captured[0]!.u.usefulnessScore).toBe(4);
  });

  it("helpful=true still increments timesHelpful", async () => {
    const captured: Array<{ id: string; u: Record<string, unknown> }> = [];
    const tool = MemoryRate(makeStore(makeNode(), captured));
    await tool.execute({ label: "test:node-1", helpful: true });
    expect(captured[0]!.u.timesHelpful).toBe(2);
    expect(captured[0]!.u.usefulnessScore).toBeUndefined();
  });
});

describe("MemoryRate cross-scope label resolution", () => {
  function makeScopedStore(opts: {
    byScope: Partial<Record<string, Record<string, unknown> | null>>;
    allLabels?: Array<{ label: string; scope: string }>;
    captured: Array<{ id: string; u: Record<string, unknown> }>;
  }) {
    const allNodes = Object.values(opts.byScope)
      .flatMap(m => Object.values(m ?? {}));
    return {
      async getNodeByLabel(scope: string, label: string) {
        const node = opts.byScope[scope]?.[label];
        if (!node) throw new Error(`Memory node not found: ${scope}:${label}`);
        return node;
      },
      async getNode(id: string) {
        const node = allNodes.find(n => (n as { id?: string }).id === id);
        if (!node) throw new Error(`Memory node not found: ${id}`);
        return node;
      },
      async listNodes() {
        return (opts.allLabels ?? []).map(n => ({ ...makeNode({ label: n.label, scope: n.scope }) }));
      },
      async updateNode(id: string, u: Record<string, unknown>) { opts.captured.push({ id, u }); },
      async logToolCall() { /* empty */ },
    } as unknown as MemoryStore;
  }

  it("resolves a global node without scope (the invitation's call shape)", async () => {
    const captured: Array<{ id: string; u: Record<string, unknown> }> = [];
    const globalNode = makeNode({ id: "g-node", scope: "global", label: "rule:feature:memory-tool-usage" });
    const tool = MemoryRate(makeScopedStore({
      byScope: { global: { "rule:feature:memory-tool-usage": globalNode } },
      captured,
    }));
    const result = await tool.execute({ label: "rule:feature:memory-tool-usage", helpful: false });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.id).toBe("g-node");
    expect(result).toContain("downvoted");
  });

  it("preferred scope still wins when the label exists in both scopes", async () => {
    const captured: Array<{ id: string; u: Record<string, unknown> }> = [];
    const projNode = makeNode({ id: "p-node", scope: "project", label: "shared:label" });
    const globNode = makeNode({ id: "g-node", scope: "global", label: "shared:label" });
    const tool = MemoryRate(makeScopedStore({
      byScope: { project: { "shared:label": projNode }, global: { "shared:label": globNode } },
      captured,
    }));
    await tool.execute({ label: "shared:label", helpful: false });
    expect(captured[0]!.id).toBe("p-node");
  });

  it("explicit scope=global prefers global", async () => {
    const captured: Array<{ id: string; u: Record<string, unknown> }> = [];
    const projNode = makeNode({ id: "p-node", scope: "project", label: "shared:label" });
    const globNode = makeNode({ id: "g-node", scope: "global", label: "shared:label" });
    const tool = MemoryRate(makeScopedStore({
      byScope: { project: { "shared:label": projNode }, global: { "shared:label": globNode } },
      captured,
    }));
    await tool.execute({ label: "shared:label", scope: "global", helpful: false });
    expect(captured[0]!.id).toBe("g-node");
  });

  it("hallucinated label errors with trigram-similar candidates", async () => {
    const captured: Array<{ id: string; u: Record<string, unknown> }> = [];
    const tool = MemoryRate(makeScopedStore({
      byScope: {},
      allLabels: [
        { label: "knowledge:ranking-system-facts", scope: "project" },
        { label: "arch:ranking-system", scope: "project" },
        { label: "rule:mandatory:memory", scope: "global" },
      ],
      captured,
    }));
    await expect(tool.execute({ label: "knowledge:ranking-system-linear-model-architecture", helpful: false }))
      .rejects.toThrow(/similar.*ranking-system/i);
  });

  it("total-miss error names both searched scopes, not just the last attempt", async () => {
    // Regression: the last lookup is always the non-preferred scope, so the
    // raw error claimed "global:" even with scope=project passed — agents
    // then retried scope variants of a label that exists nowhere.
    const captured: Array<{ id: string; u: Record<string, unknown> }> = [];
    const tool = MemoryRate(makeScopedStore({ byScope: {}, captured }));
    await expect(tool.execute({ label: "knowledge:does-not-exist", scope: "project", helpful: true }))
      .rejects.toThrow(/searched scopes: project, global/);
    try {
      await tool.execute({ label: "knowledge:does-not-exist", scope: "project", helpful: true });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(String(err)).not.toContain("not found: global:knowledge:does-not-exist");
    }
  });

  it("non-not-found lookup errors surface verbatim", async () => {
    const captured: Array<{ id: string; u: Record<string, unknown> }> = [];
    const store = {
      async getNodeByLabel() { throw new Error(`Invalid label "X! Use letters/numbers…`); },
      async getNode() { throw new Error("Memory node not found: x"); },
      async listNodes() { return []; },
      async updateNode(id: string, u: Record<string, unknown>) { captured.push({ id, u }); },
      async logToolCall() { /* empty */ },
    } as unknown as MemoryStore;
    const tool = MemoryRate(store);
    await expect(tool.execute({ label: "bad", helpful: true }))
      .rejects.toThrow(/Invalid label/);
  });
});

describe("MemoryGet score exposure", () => {
  it("includes usefulness, times used and times helpful", async () => {
    const tool = MemoryGet(makeStore(makeNode(), []) as unknown as MemoryStore);
    const result = await tool.execute({ label: "test:node-1" }) as unknown as string;
    expect(result).toContain("Usefulness: 1.2/5 (used 3×, helpful 1×)");
  });
});
