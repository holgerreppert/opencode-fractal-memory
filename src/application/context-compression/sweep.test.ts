import { describe, expect, test, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createSqliteMemoryStore, type MemoryStore } from "../../storage/sqlite";
import { runHistorySweep } from "./sweep";
import { archiveOneMessage, type FetchedMessage } from "./archive-core";
import { MemConfigSchema } from "../../infrastructure/config/config";

// Sweep tests (archive lifecycle, 2026-12-26): expired contexthistory nodes
// must REALLY be deleted (sticky does not shield the TTL path — sticky only
// guards the importance-based pruneNodes), registry entries citing dead labels
// must be pruned, and the append path must survive a purge (UNIQUE label slot).

const stores: MemoryStore[] = [];

function makeStore(): MemoryStore {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-"));
  const store = createSqliteMemoryStore(tmp, path.join(tmp, "memory.db"));
  stores.push(store);
  return store;
}

afterEach(async () => {
  for (const s of stores.splice(0)) {
    try {
      await s.close();
    } catch { /* already closed */ }
  }
});

function msg(id: string): FetchedMessage {
  return { id, role: "user", parts: [{ type: "text", text: "hello world" }] };
}

async function makeChainNode(store: MemoryStore, label: string, ttlDays: number): Promise<string> {
  const node = await store.createNode({
    scope: "project",
    label,
    content: "chain content",
    type: "contexthistory",
    level: 0,
    parentIds: null,
    embedding: null,
    embeddingSegments: null,
    importance: 0.5,
    usefulnessScore: 0.1,
    source: "auto_extract",
    summary: "test chain node",
    sticky: true,
    ttlDays,
  });
  return node.id;
}

async function makeRegistry(store: MemoryStore, label: string, entries: unknown[]): Promise<void> {
  await store.createNode({
    scope: "project",
    label,
    content: JSON.stringify({ entries }),
    type: "contexthistory",
    level: 0,
    parentIds: null,
    embedding: null,
    embeddingSegments: null,
    importance: 0.5,
    usefulnessScore: 0.1,
    source: "auto_extract",
    summary: "test registry",
    sticky: true,
    tags: ["contexthistory", "index"],
    metadata: { currentHistoryIndex: 0, kind: "context-history-index" },
  });
}

async function readRegistry(store: MemoryStore, label: string): Promise<Array<Record<string, unknown>> | null> {
  const node = await store.getNodeByLabel("project", label, true).catch(() => null);
  if (!node) return null;
  try {
    return (JSON.parse(node.content ?? "{}") as { entries?: Array<Record<string, unknown>> }).entries ?? [];
  } catch {
    return null;
  }
}

describe("runHistorySweep — TTL made real", () => {
  test("deletes expired nodes (sticky chain + episodic) but never skills or alive nodes", async () => {
    const store = makeStore();
    await makeChainNode(store, "contexthistory:ses-sweep-a:0", -1); // expired — sticky must NOT shield it
    await makeChainNode(store, "contexthistory:ses-sweep-b:0", 7); // alive
    await store.createNode({
      scope: "project",
      label: "note:expired-sweep",
      content: "x",
      type: "note",
      level: 0,
      parentIds: null,
      embedding: null,
      embeddingSegments: null,
      importance: 0.5,
      usefulnessScore: 0.1,
      source: "auto_extract",
      summary: "expired episodic",
      ttlDays: -1,
    });
    await store.createNode({
      scope: "project",
      label: "skill:keep-sweep",
      content: "x",
      type: "skill",
      level: 0,
      parentIds: null,
      embedding: null,
      embeddingSegments: null,
      importance: 0.5,
      usefulnessScore: 0.1,
      source: "auto_extract",
      summary: "expired but skill-exempt",
      ttlDays: -1,
    });

    const result = await runHistorySweep(store);

    expect(result.deletedNodes).toBe(2); // chain + note; skill exempt (type filter)
    expect(await store.getNodeByLabel("project", "contexthistory:ses-sweep-a:0", true).catch(() => null)).toBeNull();
    expect(await store.getNodeByLabel("project", "note:expired-sweep", true).catch(() => null)).toBeNull();
    expect(await store.getNodeByLabel("project", "skill:keep-sweep", true)).not.toBeNull();
    expect(await store.getNodeByLabel("project", "contexthistory:ses-sweep-b:0", true)).not.toBeNull();
  });

  test("prunes registry entries whose target is gone, keeps entries with living targets", async () => {
    const store = makeStore();
    await makeChainNode(store, "contexthistory:ses-sweep-c:0", -1); // will die
    await makeChainNode(store, "contexthistory:ses-sweep-d:0", 7); // lives
    await makeRegistry(store, "contexthistory:index:ses-sweep-t2", [
      { ref: "m0001", msgId: "m1", status: "archived", summary: "dead", label: "contexthistory:ses-sweep-c:0", topic: "t" },
      { ref: "m0002", msgId: "m2", status: "archived", summary: "alive", label: "contexthistory:ses-sweep-d:0", topic: "t" },
    ]);

    const result = await runHistorySweep(store);

    expect(result.deletedNodes).toBe(1);
    expect(result.prunedEntries).toBe(1);
    expect(result.removedRegistries).toBe(0);
    const entries = await readRegistry(store, "contexthistory:index:ses-sweep-t2");
    expect(entries).not.toBeNull();
    expect(entries).toHaveLength(1);
    expect(entries?.[0]?.label).toBe("contexthistory:ses-sweep-d:0");
  });

  test("deletes a registry that ends up with no entries", async () => {
    const store = makeStore();
    await makeChainNode(store, "contexthistory:ses-sweep-e:0", -1);
    await makeRegistry(store, "contexthistory:index:ses-sweep-t3", [
      { ref: "m0001", msgId: "m1", status: "archived", summary: "dead", label: "contexthistory:ses-sweep-e:0", topic: "t" },
    ]);

    const result = await runHistorySweep(store);

    expect(result.prunedEntries).toBe(1);
    expect(result.removedRegistries).toBe(1);
    expect(await store.getNodeByLabel("project", "contexthistory:index:ses-sweep-t3", true).catch(() => null)).toBeNull();
  });

  test("keeps entries it cannot identify (no label field — legacy format) and empty registries stay only if entries remain", async () => {
    const store = makeStore();
    await makeRegistry(store, "contexthistory:index:ses-sweep-t4", [
      { ref: "m0001", status: "archived", summary: "no label here" },
    ]);

    const result = await runHistorySweep(store);

    expect(result.prunedEntries).toBe(0);
    expect(result.removedRegistries).toBe(0);
    const entries = await readRegistry(store, "contexthistory:index:ses-sweep-t4");
    expect(entries).toHaveLength(1);
  });

  test("append after purge recreates the node cleanly — no UNIQUE-label crash, fresh TTL window", async () => {
    const store = makeStore();
    const first = await archiveOneMessage(
      store,
      "ses-sweep-recreate",
      { messageId: "m1", topic: "t", description: "first" },
      msg("m1"),
      -1, // already expired → swept
    );

    const sweep1 = await runHistorySweep(store);
    expect(sweep1.deletedNodes).toBe(1);
    expect(sweep1.prunedEntries).toBe(1);
    expect(sweep1.removedRegistries).toBe(1); // sole entry died → registry removed
    expect(await store.getNodeByLabel("project", first.label, true).catch(() => null)).toBeNull();

    // Re-archive the same session: label slot is free, registry is recreated.
    const second = await archiveOneMessage(
      store,
      "ses-sweep-recreate",
      { messageId: "m2", topic: "t", description: "second" },
      msg("m2"),
      7,
    );
    expect(second.label).toBe(first.label); // same index — UNIQUE slot must not collide
    const node = await store.getNodeByLabel("project", second.label, true);
    expect(node).not.toBeNull();
    expect(node.expiresAt).not.toBeNull();
    expect(node.expiresAt!.getTime()).toBeGreaterThan(Date.now());
    const entries = await readRegistry(store, "contexthistory:index:ses-sweep-recreate");
    expect(entries).toHaveLength(1);
    expect(entries?.[0]?.msgId).toBe("m2");
  });

  test("archiveOneMessage honors ttlDays (14d window)", async () => {
    const store = makeStore();
    const res = await archiveOneMessage(
      store,
      "ses-sweep-ttl14",
      { messageId: "m1", topic: "t", description: "d" },
      msg("m1"),
      14,
    );
    const node = await store.getNodeByLabel("project", res.label, true);
    const dayMs = 86_400_000;
    expect(node.expiresAt).not.toBeNull();
    expect(node.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 13 * dayMs);
    expect(node.expiresAt!.getTime()).toBeLessThan(Date.now() + 15 * dayMs);
  });

  test("purges orphan index rows left by a raw node delete (legacy leak), keeps live node rows", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-"));
    const dbPath = path.join(tmp, "memory.db");
    const store = createSqliteMemoryStore(tmp, dbPath);
    stores.push(store);

    const doomed = await makeChainNode(store, "contexthistory:ses-sweep-orphan:0", 7);
    await makeChainNode(store, "contexthistory:ses-sweep-orphan:1", 7); // lives

    // Simulate the pre-2026-12-20 leak: delete the node row WITHOUT touching
    // its index rows (the raw queryDeleteNode path).
    const raw = new Database(dbPath);
    raw.run("DELETE FROM memory_nodes WHERE id = ?", [doomed]);
    raw.close();

    const result = await runHistorySweep(store);

    expect(result.orphanIndexRows.bm25Index).toBeGreaterThan(0);
    expect(result.orphanIndexRows.bm25DocStats).toBe(1);

    // No orphan rows remain, and the surviving node's index rows are intact.
    const check = new Database(dbPath);
    const orphans = check
      .query("SELECT COUNT(*) AS c FROM bm25_index WHERE node_id NOT IN (SELECT id FROM memory_nodes)")
      .get() as { c: number };
    const aliveRows = check
      .query("SELECT COUNT(*) AS c FROM bm25_index i WHERE i.node_id = (SELECT id FROM memory_nodes WHERE label = 'contexthistory:ses-sweep-orphan:1')")
      .get() as { c: number };
    check.close();
    expect(orphans.c).toBe(0);
    expect(aliveRows.c).toBeGreaterThan(0);
  });
});

describe("contextCompression.historyTtlDays config", () => {
  test("absent contextCompression block → undefined (no key at all)", () => {
    const parsed = MemConfigSchema.parse({});
    expect(parsed.contextCompression).toBeUndefined();
  });

  test("contextCompression without historyTtlDays → default 7 (2026-12-26 write-only audit)", () => {
    const parsed = MemConfigSchema.parse({ contextCompression: {} });
    expect(parsed.contextCompression?.historyTtlDays).toBe(7);
  });

  test("explicit historyTtlDays survives parse", () => {
    const parsed = MemConfigSchema.parse({ contextCompression: { historyTtlDays: 14 } });
    expect(parsed.contextCompression?.historyTtlDays).toBe(14);
  });

  test("zero or negative historyTtlDays is rejected", () => {
    expect(() => MemConfigSchema.parse({ contextCompression: { historyTtlDays: 0 } })).toThrow();
    expect(() => MemConfigSchema.parse({ contextCompression: { historyTtlDays: -1 } })).toThrow();
  });
});
