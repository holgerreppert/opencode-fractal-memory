import { describe, expect, test } from "bun:test";
import { parseCandidates } from "./candidates";
import type { MemoryStore, MemoryNode } from "../../storage/sqlite";

function makeNode(overrides: Partial<MemoryNode>): MemoryNode {
  return {
    id: "id-1",
    scope: "project",
    label: "fact:example",
    content: "example content",
    summary: null,
    keywords: null,
    level: 2,
    parentIds: [],
    embedding: null,
    embeddingSegments: null,
    createdAt: 0,
    updatedAt: 0,
    importance: 0.7,
    accessCount: 3,
    lastAccessed: null,
    type: "fact",
    category: "semantic",
    supertype: "declarative",
    domain: "knowledge",
    tags: [],
    source: "manual",
    metadata: null,
    sticky: 0,
    ttlDays: null,
    expiresAt: null,
    confidence: 0.8,
    lastVerified: null,
    verificationCount: 1,
    usefulnessScore: 0.6,
    timesUsed: 2,
    timesHelpful: 1,
    projectName: null,
    derivedFrom: null,
    derivation: null,
    status: null,
    validFrom: null,
    validUntil: null,
    ...overrides,
  } as MemoryNode;
}

interface StoreMock {
  store: MemoryStore;
  byIdsCalls: string[][];
  byLabelsCalls: string[][];
}

function makeStore(nodes: MemoryNode[]): StoreMock {
  const byIdsCalls: string[][] = [];
  const byLabelsCalls: string[][] = [];
  const store = {
    async getNodesByIds(ids: string[]) {
      byIdsCalls.push(ids);
      return nodes.filter(n => ids.includes(n.id));
    },
    async getNodesByLabels(labels: string[]) {
      byLabelsCalls.push(labels);
      return nodes.filter(n => n.label && labels.includes(n.label));
    },
  } as unknown as MemoryStore;
  return { store, byIdsCalls, byLabelsCalls };
}

const INDEX_LINE = (entries: Array<{ id: string; label?: string }>) =>
  `<!--memory-search-index:${JSON.stringify(entries)}-->`;

describe("parseCandidates — structured index (new format)", () => {
  test("hydrates by id in ONE batch call, never touches label lookup", async () => {
    const node = makeNode({ id: "id-1", label: "fact:alpha", content: "alpha content" });
    const { store, byIdsCalls, byLabelsCalls } = makeStore([node]);
    const text = [
      "## Memory Search Results (1 matches)",
      "",
      "### [L2] [semantic] [knowledge] fact:alpha - 85% match",
      "alpha content",
      INDEX_LINE([{ id: "id-1", label: "fact:alpha" }]),
      "",
      "**Self-Reflection**: ...",
    ].join("\n");

    const result = await parseCandidates(text, store);

    expect(byIdsCalls).toEqual([["id-1"]]);
    expect(byLabelsCalls).toEqual([]);
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe("id-1");
    expect(result[0]!.label).toBe("fact:alpha");
    expect(result[0]!.content).toBe("alpha content");
    expect(result[0]!.importance).toBe(0.7);
  });

  test("missing node id falls back to synthetic candidate (keeps count/order)", async () => {
    const { store, byIdsCalls } = makeStore([]);
    const text = `intro\n${INDEX_LINE([{ id: "gone-id", label: "fact:gone" }])}`;

    const result = await parseCandidates(text, store);

    expect(byIdsCalls).toHaveLength(1);
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe("fact:gone");
    expect(result[0]!.content).toBe("");
    expect(result[0]!.confidence).toBe(0.5);
  });

  test("malformed index falls back to legacy header parsing", async () => {
    const node = makeNode({ id: "id-2", label: "fact:beta" });
    const { store, byIdsCalls, byLabelsCalls } = makeStore([node]);
    const text = [
      "### [L2] fact:beta - 40% match",
      "beta content",
      "<!--memory-search-index:[not-valid-json-->",
    ].join("\n");

    const result = await parseCandidates(text, store);

    expect(byIdsCalls).toEqual([]);
    expect(byLabelsCalls).toEqual([["fact:beta"]]);
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe("id-2");
  });
});

describe("parseCandidates — legacy header format", () => {
  test("parses category + domain tags (2 tags were broken with the old 1-tag regex)", async () => {
    const node = makeNode({ id: "id-3", label: "lesson:gamma" });
    const { store, byLabelsCalls } = makeStore([node]);
    const text = "### [L1] [semantic] [rules] lesson:gamma - 92% match\nlesson content";

    const result = await parseCandidates(text, store);

    expect(byLabelsCalls).toEqual([["lesson:gamma"]]);
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe("id-3");
    expect(result[0]!.label).toBe("lesson:gamma");
  });

  test("ONE batch label call for multiple headers (was N+1)", async () => {
    const a = makeNode({ id: "id-a", label: "fact:aaa" });
    const b = makeNode({ id: "id-b", label: "fact:bbb" });
    const { store, byLabelsCalls } = makeStore([a, b]);
    const text = [
      "### [L2] fact:aaa - 80% match",
      "aaa",
      "### [L2] fact:bbb - 70% match",
      "bbb",
    ].join("\n");

    const result = await parseCandidates(text, store);

    expect(byLabelsCalls).toEqual([["fact:aaa", "fact:bbb"]]);
    expect(result.map(r => r.id)).toEqual(["id-a", "id-b"]);
  });

  test("unknown label yields synthetic candidate, others still resolve", async () => {
    const a = makeNode({ id: "id-a", label: "fact:aaa" });
    const { store } = makeStore([a]);
    const text = [
      "### [L2] fact:aaa - 80% match",
      "aaa",
      "### [L2] fact:missing - 10% match",
      "",
    ].join("\n");

    const result = await parseCandidates(text, store);

    expect(result).toHaveLength(2);
    expect(result[0]!.id).toBe("id-a");
    expect(result[1]!.id).toBe("fact:missing");
    expect(result[1]!.content).toBe("");
  });

  test("no headers and no index → empty", async () => {
    const { store, byIdsCalls, byLabelsCalls } = makeStore([]);
    const result = await parseCandidates("nothing to see here", store);
    expect(result).toEqual([]);
    expect(byIdsCalls).toEqual([]);
    expect(byLabelsCalls).toEqual([]);
  });
});
