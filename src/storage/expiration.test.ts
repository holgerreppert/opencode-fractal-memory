import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { getExpiredNodes, deleteExpiredNodes, pruneNodes } from "./expiration";
import { runMigrations } from "./migrations";
import type { MemoryNode } from "./types";

type MemoryScope = "global" | "project";

function makeNode(overrides: Partial<MemoryNode> = {}): MemoryNode {
  return {
    id: overrides.id ?? "node-1",
    scope: overrides.scope ?? "project",
    label: overrides.label ?? "test-node",
    content: overrides.content ?? "Some content",
    summary: overrides.summary ?? null,
    level: overrides.level ?? 0,
    parentIds: overrides.parentIds ?? null,
    embedding: overrides.embedding ?? null,
    createdAt: overrides.createdAt ?? new Date(),
    updatedAt: overrides.updatedAt ?? new Date(),
    importance: overrides.importance ?? 0.5,
    accessCount: overrides.accessCount ?? 0,
    lastAccessed: overrides.lastAccessed ?? null,
    type: overrides.type ?? null,
    category: overrides.category ?? null,
    supertype: overrides.supertype ?? null,
    domain: overrides.domain ?? null,
    metadata: overrides.metadata ?? null,
    sticky: overrides.sticky ?? false,
    tags: overrides.tags ?? null,
    source: overrides.source ?? null,
    confidence: overrides.confidence ?? 0,
    lastVerified: overrides.lastVerified ?? null,
    verificationCount: overrides.verificationCount ?? 0,
    usefulnessScore: overrides.usefulnessScore ?? 0,
    timesUsed: overrides.timesUsed ?? 0,
    timesHelpful: overrides.timesHelpful ?? 0,
    ttlDays: overrides.ttlDays ?? null,
    expiresAt: overrides.expiresAt ?? null,
    projectName: overrides.projectName ?? null,
  };
}

function setup() {
  const db = new Database(":memory:");
  runMigrations(db);
  const getDb = async () => db;

  function insertNode(overrides: {
    id?: string;
    scope?: string;
    expiresAt?: number | null;
    type?: string | null;
    sticky?: number;
    importance?: number;
    accessCount?: number;
    updatedAt?: number;
    label?: string;
    projectName?: string;
  } = {}) {
    const now = Date.now();
    const id = overrides.id ?? `n-${Math.random().toString(36).slice(2, 8)}`;
    db.run(
      `INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata, sticky, confidence, last_verified, expires_at, project_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, overrides.scope ?? "project", overrides.label ?? "test",
        "content", null, 0, null, null, now, overrides.updatedAt ?? now,
        overrides.importance ?? 0.5, overrides.accessCount ?? 0, null,
        overrides.type ?? null, null, overrides.sticky ?? 0, 0.5, null,
        overrides.expiresAt ?? null, overrides.projectName ?? null,
      ],
    );
    return id;
  }

  return { db, getDb, insertNode };
}

describe("getExpiredNodes", () => {
  test("returns expired nodes", async () => {
    const { getDb, insertNode } = setup();
    insertNode({ id: "expired", expiresAt: Date.now() - 1000 });
    insertNode({ id: "not-expired", expiresAt: Date.now() + 86400000 });

    const expired = await getExpiredNodes(getDb, "project");
    const ids = expired.map(n => n.id);
    expect(ids).toContain("expired");
    expect(ids).not.toContain("not-expired");
  });

  test("skips nodes without expires_at", async () => {
    const { getDb, insertNode } = setup();
    insertNode({ id: "no-expiry" });

    const expired = await getExpiredNodes(getDb, "project");
    expect(expired.find(n => n.id === "no-expiry")).toBeUndefined();
  });

  test("skips skill type nodes", async () => {
    const { getDb, insertNode } = setup();
    insertNode({ id: "skill-expired", expiresAt: Date.now() - 1000, type: "skill" });

    const expired = await getExpiredNodes(getDb, "project");
    expect(expired.find(n => n.id === "skill-expired")).toBeUndefined();
  });

  test("skips structural label families (rule/arch/hub) even when expired", async () => {
    const { getDb, insertNode } = setup();
    insertNode({ id: "rule-exp", expiresAt: Date.now() - 1000, label: "rule:mandatory:intent" });
    insertNode({ id: "arch-exp", expiresAt: Date.now() - 1000, label: "arch:ranking-system" });
    insertNode({ id: "hub-exp", expiresAt: Date.now() - 1000, label: "fact:opencode-fractal-memory-hub" });
    insertNode({ id: "normal-exp", expiresAt: Date.now() - 1000, label: "task:ordinary" });

    const expired = await getExpiredNodes(getDb, "project");
    const ids = expired.map(n => n.id);
    expect(ids).toEqual(["normal-exp"]);
  });

  test("returns empty when no expired nodes", async () => {
    const { getDb, insertNode } = setup();
    insertNode({ id: "future", expiresAt: Date.now() + 86400000 });

    const expired = await getExpiredNodes(getDb, "project");
    expect(expired).toHaveLength(0);
  });

  test("scopes to \"all\" searches both scopes", async () => {
    const { getDb, insertNode } = setup();
    insertNode({ id: "global-expired", scope: "global", expiresAt: Date.now() - 1000 });
    insertNode({ id: "project-expired", scope: "project", expiresAt: Date.now() - 1000 });

    const expired = await getExpiredNodes(getDb, "all");
    const ids = expired.map(n => n.id);
    expect(ids).toContain("global-expired");
    expect(ids).toContain("project-expired");
  });

  test("getExpiredNodes filters by projectName", async () => {
    const { getDb, insertNode } = setup();
    insertNode({ id: "a-expired", expiresAt: Date.now() - 1000, projectName: "project-a" });
    insertNode({ id: "b-expired", expiresAt: Date.now() - 1000, projectName: "project-b" });

    const expired = await getExpiredNodes(getDb, "project", "project-a");
    const ids = expired.map(n => n.id);
    expect(ids).toContain("a-expired");
    expect(ids).not.toContain("b-expired");
  });
});

describe("deleteExpiredNodes", () => {
  test("deletes expired nodes", async () => {
    const { getDb, db, insertNode } = setup();
    insertNode({ id: "to-delete", expiresAt: Date.now() - 1000 });

    const deleted = await deleteExpiredNodes(getDb, "project");
    expect(deleted).toBe(1);

    const row = db.query("SELECT id FROM memory_nodes WHERE id = ?").get("to-delete");
    expect(row).toBeNull();
  });

  test("does not delete non-expired nodes", async () => {
    const { getDb, insertNode } = setup();
    insertNode({ id: "keep", expiresAt: Date.now() + 86400000 });

    const deleted = await deleteExpiredNodes(getDb, "project");
    expect(deleted).toBe(0);
  });

  test("skips skill type expired nodes", async () => {
    const { getDb, insertNode } = setup();
    insertNode({ id: "skill-exp", expiresAt: Date.now() - 1000, type: "skill" });

    const deleted = await deleteExpiredNodes(getDb, "project");
    expect(deleted).toBe(0);
  });

  test("never deletes structural label families (rule/arch/hub)", async () => {
    const { getDb, db, insertNode } = setup();
    insertNode({ id: "rule-exp", expiresAt: Date.now() - 1000, label: "rule:mandatory:intent" });
    insertNode({ id: "arch-exp", expiresAt: Date.now() - 1000, label: "arch:ranking-system" });
    insertNode({ id: "hub-exp", expiresAt: Date.now() - 1000, label: "fact:opencode-fractal-memory-hub" });
    insertNode({ id: "normal-exp", expiresAt: Date.now() - 1000, label: "task:ordinary" });

    const deleted = await deleteExpiredNodes(getDb, "project");
    expect(deleted).toBe(1);

    const normal = db.query("SELECT id FROM memory_nodes WHERE id = ?").get("normal-exp");
    expect(normal).toBeNull();
    for (const id of ["rule-exp", "arch-exp", "hub-exp"]) {
      const row = db.query("SELECT id FROM memory_nodes WHERE id = ?").get(id);
      expect(row).not.toBeNull();
    }
  });

  test("deletes across all scopes", async () => {
    const { getDb, insertNode } = setup();
    insertNode({ id: "g-del", scope: "global", expiresAt: Date.now() - 1000 });
    insertNode({ id: "p-del", scope: "project", expiresAt: Date.now() - 1000 });

    const deleted = await deleteExpiredNodes(getDb, "all");
    expect(deleted).toBe(2);
  });

  test("deleteExpiredNodes filters by projectName", async () => {
    const { getDb, db, insertNode } = setup();
    insertNode({ id: "a-del", expiresAt: Date.now() - 1000, projectName: "project-a" });
    insertNode({ id: "b-del", expiresAt: Date.now() - 1000, projectName: "project-b" });

    const deleted = await deleteExpiredNodes(getDb, "project", "project-a");
    expect(deleted).toBe(1);

    const row = db.query("SELECT id FROM memory_nodes WHERE id = ?").get("a-del");
    expect(row).toBeNull();
    const kept = db.query("SELECT id FROM memory_nodes WHERE id = ?").get("b-del");
    expect(kept).not.toBeNull();
  });
});

describe("pruneNodes", () => {
  test("returns prunable low-importance stale nodes", async () => {
    const { getDb, insertNode } = setup();
    const old = Date.now() - 200 * 24 * 60 * 60 * 1000;
    insertNode({ id: "prunable", importance: 0.1, accessCount: 0, updatedAt: old });

    const listNodes = async () => [makeNode({ id: "prunable", importance: 0.1, accessCount: 0, scope: "project", updatedAt: new Date(old), sticky: false })];

    const result = await pruneNodes({ getDb, listNodes }, "project", { dryRun: true, minImportance: 0.5 });
    expect(result.prunable.length).toBeGreaterThanOrEqual(1);
  });

  test("does not prune high importance nodes", async () => {
    const listNodes = async () => [makeNode({ id: "important", importance: 0.95, accessCount: 0, scope: "project", sticky: false })];

    const result = await pruneNodes({ getDb: async () => new Database(":memory:"), listNodes }, "project", { dryRun: true, maxAgeDays: 1 });
    expect(result.prunable).toHaveLength(0);
  });

  test("skips sticky nodes when excludeSticky is true", async () => {
    const listNodes = async () => [makeNode({ id: "sticky", importance: 0.1, accessCount: 0, scope: "project", sticky: true })];

    const result = await pruneNodes({ getDb: async () => new Database(":memory:"), listNodes }, "project", { dryRun: true });
    expect(result.prunable).toHaveLength(0);
  });

  test("skips core label nodes", async () => {
    const listNodes = async () => [makeNode({ id: "core", label: "persona", importance: 0.1, accessCount: 0, scope: "project", sticky: false })];

    const result = await pruneNodes({ getDb: async () => new Database(":memory:"), listNodes }, "project", { dryRun: true });
    expect(result.prunable).toHaveLength(0);
  });

  test("includes sticky nodes when excludeSticky is false", async () => {
    const listNodes = async () => [makeNode({ id: "sticky-included", importance: 0.1, accessCount: 0, scope: "project", sticky: true })];

    const result = await pruneNodes({ getDb: async () => new Database(":memory:"), listNodes }, "project", { dryRun: true, excludeSticky: false, minImportance: 0.5 });
    expect(result.prunable.length).toBeGreaterThanOrEqual(1);
  });

  test("pruneNodes filters by projectName", async () => {
    const nodes = [
      makeNode({ id: "a-low", projectName: "project-a", importance: 0.1, accessCount: 0, scope: "project", sticky: false }),
      makeNode({ id: "b-low", projectName: "project-b", importance: 0.1, accessCount: 0, scope: "project", sticky: false }),
    ];
    const listNodes = async (_s: unknown, _l?: unknown, _lim?: unknown, _off?: unknown, _ie?: unknown, projectName?: string) =>
      projectName ? nodes.filter(n => n.projectName === projectName) : nodes;

    const result = await pruneNodes({ getDb: async () => new Database(":memory:"), listNodes }, "project", { dryRun: true, minImportance: 0.5 }, "project-a");
    expect(result.prunable.length).toBe(1);
    expect(result.prunable[0].projectName).toBe("project-a");
  });
});

describe("dependent-row cleanup on bulk deletes", () => {
  function seedDependents(db: Database, id: string): void {
    db.run("INSERT INTO bm25_index (term, node_id, frequency, scope) VALUES ('sterm', ?, 1, 'project')", [id]);
    db.run("INSERT INTO bm25_doc_stats (node_id, token_count, scope) VALUES (?, 5, 'project')", [id]);
    db.run("INSERT INTO memory_links (source_id, target_label) VALUES (?, 'other-label')", [id]);
    db.run(
      "INSERT INTO temporal_edges (id, source_node_id, target_node_id, edge_type, scope, created_at) VALUES ('te-x-' || ?, ?, 'b-del', 'causes', 'project', 1)",
      [id, id],
    );
  }
  function countDependents(db: Database, id: string): number {
    const one = (sql: string) => (db.query(sql).get(id) as { c: number }).c;
    return (
      one("SELECT COUNT(*) c FROM bm25_index WHERE node_id = ?") +
      one("SELECT COUNT(*) c FROM bm25_doc_stats WHERE node_id = ?") +
      one("SELECT COUNT(*) c FROM memory_links WHERE source_id = ?") +
      one("SELECT COUNT(*) c FROM temporal_edges WHERE source_node_id = ?")
    );
  }

  test("deleteExpiredNodes purges BM25, links and temporal edges for deleted nodes", async () => {
    const { db, getDb, insertNode } = setup();
    insertNode({ id: "exp-1", expiresAt: Date.now() - 1000 });
    insertNode({ id: "keep-1" });
    seedDependents(db, "exp-1");
    seedDependents(db, "keep-1");

    const deleted = await deleteExpiredNodes(getDb, "project");
    expect(deleted).toBe(1);
    expect(countDependents(db, "exp-1")).toBe(0);
    expect(countDependents(db, "keep-1")).toBe(4);
  });

  test("pruneNodes purges BM25, links and temporal edges for pruned nodes", async () => {
    const { db, getDb, insertNode } = setup();
    const old = Date.now() - 200 * 24 * 60 * 60 * 1000;
    insertNode({ id: "stale-1", updatedAt: old, accessCount: 0, importance: 0.1, type: "fact" });
    insertNode({ id: "keep-2" });
    seedDependents(db, "stale-1");
    seedDependents(db, "keep-2");

    const listNodes = async () => [
      makeNode({ id: "stale-1", updatedAt: new Date(old), importance: 0.1, accessCount: 0 }),
      makeNode({ id: "keep-2", importance: 0.5 }),
    ];

    const { pruned } = await pruneNodes({ getDb, listNodes }, "project", { dryRun: false, minImportance: 0.5 });
    expect(pruned).toBe(1);
    expect(countDependents(db, "stale-1")).toBe(0);
    expect(countDependents(db, "keep-2")).toBe(4);
  });
});
