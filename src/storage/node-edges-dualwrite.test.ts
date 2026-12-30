import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { createMemoryStore } from "../memory";

async function mkTmpDir(): Promise<{ dir: string; globalDbPath: string }> {
  const root = await fs.mkdtemp(path.join("/tmp/", "opencode-edges-dualwrite-"));
  return { dir: root, globalDbPath: path.join(root, "global-memory.db") };
}

/** Read parent edges directly — the dual-write is a storage-layer guarantee, tested via SQL. */
async function edgesByKind(dbPath: string, kind: string): Promise<Array<{ from_id: string; to_id: string }>> {
  const { Database } = await import("bun:sqlite");
  const db = new Database(dbPath, { readonly: true });
  const rows = db.query("SELECT from_id, to_id FROM node_edges WHERE kind = ?").all(kind) as Array<{ from_id: string; to_id: string }>;
  db.close();
  return rows;
}

async function parentEdges(dbPath: string): Promise<Array<{ from_id: string; to_id: string }>> {
  return edgesByKind(dbPath, "parent");
}

describe("node_edges dual-write consistency (v42)", () => {
  test("createNode with parentIds → edges exist (id AND label resolution)", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    const parent = await store.createNode({
      source: "test",
      scope: "project",
      label: "dualwrite:parent",
      content: "parent content",
      summary: null,
      level: 0,
      parentIds: null,
      embedding: null,
      importance: 0.5,
      type: "note",
      metadata: null,
    });
    const childByLabel = await store.createNode({
      source: "test",
      scope: "project",
      label: "dualwrite:child-label",
      content: "child by label",
      summary: null,
      level: 0,
      parentIds: ["dualwrite:parent"], // label form
      embedding: null,
      importance: 0.5,
      type: "note",
      metadata: null,
    });
    const childById = await store.createNode({
      source: "test",
      scope: "project",
      label: "dualwrite:child-id",
      content: "child by id",
      summary: null,
      level: 0,
      parentIds: [parent.id], // id form
      embedding: null,
      importance: 0.5,
      type: "note",
      metadata: null,
    });

    const edges = await parentEdges(globalDbPath);
    expect(edges).toContainEqual({ from_id: childByLabel.id, to_id: parent.id });
    expect(edges).toContainEqual({ from_id: childById.id, to_id: parent.id });

    // Unresolved label → no edge, but parent_ids cache untouched (cache semantics)
    const ghost = await store.createNode({
      source: "test",
      scope: "project",
      label: "dualwrite:ghost-child",
      content: "has unresolved parent",
      summary: null,
      level: 0,
      parentIds: ["no-such-label-anywhere"],
      embedding: null,
      importance: 0.5,
      type: "note",
      metadata: null,
    });
    const ghostEdges = edges.filter(e => e.from_id === ghost.id);
    expect(ghostEdges.length).toBe(0);
    const reloaded = await store.getNode(ghost.id);
    expect(reloaded?.parentIds).toEqual(["no-such-label-anywhere"]);
  });

  test("updateNode parentIds → edges match new JSON (add + remove)", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    const p1 = await store.createNode({ source: "test", scope: "project", label: "dw:p1", content: "p1", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });
    const p2 = await store.createNode({ source: "test", scope: "project", label: "dw:p2", content: "p2", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });
    const child = await store.createNode({ source: "test", scope: "project", label: "dw:child", content: "child", summary: null, level: 0, parentIds: [p1.id], embedding: null, importance: 0.5, type: "note", metadata: null });

    // swap p1 → p2
    await store.updateNode(child.id, { parentIds: [p2.id] });

    const edges = await parentEdges(globalDbPath);
    expect(edges).toContainEqual({ from_id: child.id, to_id: p2.id });
    expect(edges).not.toContainEqual({ from_id: child.id, to_id: p1.id });

    // JSON cache matches edges
    const reloaded = await store.getNode(child.id);
    expect(reloaded?.parentIds).toEqual([p2.id]);

    // unrelated update does NOT touch edges
    await store.updateNode(child.id, { content: "changed" });
    const after = await parentEdges(globalDbPath);
    expect(after).toContainEqual({ from_id: child.id, to_id: p2.id });
  });

  test("delete via manual path → 0 orphan edges", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    const parent = await store.createNode({ source: "test", scope: "project", label: "dw:del-parent", content: "p", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });
    const child = await store.createNode({ source: "test", scope: "project", label: "dw:del-child", content: "c", summary: null, level: 0, parentIds: [parent.id], embedding: null, importance: 0.5, type: "note", metadata: null });

    await store.deleteNode(parent.id);

    const edges = await parentEdges(globalDbPath);
    expect(edges.filter(e => e.from_id === child.id || e.to_id === parent.id).length).toBe(0);

    await store.deleteNode(child.id);
    expect((await parentEdges(globalDbPath)).length).toBe(0);
  });

  test("cycle guard rejects via updateNode (A→B exists, B takes A)", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    const a = await store.createNode({ source: "test", scope: "project", label: "dw:cycle-a", content: "a", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });
    const b = await store.createNode({ source: "test", scope: "project", label: "dw:cycle-b", content: "b", summary: null, level: 0, parentIds: [a.id], embedding: null, importance: 0.5, type: "note", metadata: null });

    // B's parent is A → A now taking B would close the cycle
    let threw = false;
    try {
      await store.updateNode(a.id, { parentIds: [b.id] });
    } catch { threw = true; }
    expect(threw).toBe(true);

    // edges unchanged: a still has no parent
    const edges = await parentEdges(globalDbPath);
    expect(edges.filter(e => e.from_id === a.id).length).toBe(0);
  });
});

describe("forward-ref resolver (R1)", () => {
  test("parent_ids label resolves to an edge when the target node is created", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    const child = await store.createNode({ source: "test", scope: "project", label: "r1:child", content: "child", summary: null, level: 0, parentIds: ["r1:future-parent"], embedding: null, importance: 0.5, type: "note", metadata: null });
    // unresolved forward ref → no edge yet
    expect((await parentEdges(globalDbPath)).filter(e => e.from_id === child.id).length).toBe(0);

    const parent = await store.createNode({ source: "test", scope: "project", label: "r1:future-parent", content: "now exists", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });

    const edges = await parentEdges(globalDbPath);
    expect(edges).toContainEqual({ from_id: child.id, to_id: parent.id });

    // cache semantics unchanged: parent_ids keeps the label form (reads resolve lazily)
    const reloaded = await store.getNode(child.id);
    expect(reloaded?.parentIds).toEqual(["r1:future-parent"]);
  });

  test("stale forward-ref that would close a cycle is skipped — create still succeeds", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    // a waits on b's label while b will take a as parent → a→b would close b→a
    const a = await store.createNode({ source: "test", scope: "project", label: "r1:cyc-a", content: "a", summary: null, level: 0, parentIds: ["r1:cyc-b"], embedding: null, importance: 0.5, type: "note", metadata: null });
    const b = await store.createNode({ source: "test", scope: "project", label: "r1:cyc-b", content: "b", summary: null, level: 0, parentIds: [a.id], embedding: null, importance: 0.5, type: "note", metadata: null });

    const edges = await parentEdges(globalDbPath);
    expect(edges).toContainEqual({ from_id: b.id, to_id: a.id }); // b→a stands
    expect(edges.filter(e => e.from_id === a.id).length).toBe(0); // a→b cycle edge skipped, no partial mutation

    // cache keeps its tolerated cycle (existing read-time visited guard handles it)
    const reloadedA = await store.getNode(a.id);
    expect(reloadedA?.parentIds).toEqual(["r1:cyc-b"]);
  });

  test("pending memory_links row resolves to a references edge when target created", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    const src = await store.createNode({ source: "test", scope: "project", label: "r1:src", content: "see [[r1-future-link]] for details", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });
    // link stored as pending (target_id NULL) → no references edge yet
    expect((await edgesByKind(globalDbPath, "references")).filter(e => e.from_id === src.id).length).toBe(0);

    // link labels are colon-free (extractLinks regex) — node label must match exactly
    const tgt = await store.createNode({ source: "test", scope: "project", label: "r1-future-link", content: "target", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });

    const refs = await edgesByKind(globalDbPath, "references");
    expect(refs).toContainEqual({ from_id: src.id, to_id: tgt.id });
  });
});

describe("edge-backed readers (R2)", () => {
  test("store fractal walkers read parents from node_edges — parity with the cache", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    const parent = await store.createNode({ source: "test", scope: "project", label: "r2:parent", content: "p", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });
    const child = await store.createNode({ source: "test", scope: "project", label: "r2:child", content: "c", summary: null, level: 0, parentIds: [parent.id], embedding: null, importance: 0.5, type: "note", metadata: null });
    const grand = await store.createNode({ source: "test", scope: "project", label: "r2:grand", content: "g", summary: null, level: 0, parentIds: [child.id], embedding: null, importance: 0.5, type: "note", metadata: null });

    // depth + children stats via edge-backed getParents (store-bound callback)
    const stats = await store.getFractalStats("project");
    expect(stats.treeDepth).toBe(2);
    expect(stats.avgChildrenPerNode).toBeGreaterThan(0);

    // path climb: grand → child → parent (single-parent chains are order-identical cache vs edges)
    const frac = await store.retrieveFractal(grand.id);
    expect(frac.path.map((n) => n.id)).toEqual([grand.id, child.id, parent.id]);
    expect(frac.depth).toBe(2);

    // the edges the walkers consumed
    const edges = await parentEdges(globalDbPath);
    expect(edges).toContainEqual({ from_id: child.id, to_id: parent.id });
    expect(edges).toContainEqual({ from_id: grand.id, to_id: child.id });
  });

  test("getParentsMany batch matches cache parents — ids without edges absent (R3)", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    const p = await store.createNode({ source: "test", scope: "project", label: "r3:p", content: "p", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });
    const c1 = await store.createNode({ source: "test", scope: "project", label: "r3:c1", content: "c1", summary: null, level: 0, parentIds: [p.id], embedding: null, importance: 0.5, type: "note", metadata: null });
    const c2 = await store.createNode({ source: "test", scope: "project", label: "r3:c2", content: "c2", summary: null, level: 0, parentIds: [p.id], embedding: null, importance: 0.5, type: "note", metadata: null });

    const map = await store.getParentsMany([p.id, c1.id, c2.id], "project");
    expect(map.get(c1.id)).toEqual([p.id]);
    expect(map.get(c2.id)).toEqual([p.id]);
    expect(map.has(p.id)).toBe(false); // root: absent → route maps to null

    // parity with the cache for the listed nodes (single-parent: order identical)
    for (const id of [c1.id, c2.id]) {
      const n = await store.getNode(id);
      expect(map.get(id)).toEqual(n?.parentIds ?? null);
    }
  });

  test("content link to an EXISTING label → references edge immediately; content update replaces it (R4)", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    const tgt = await store.createNode({ source: "test", scope: "project", label: "r4-target", content: "t", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });
    const src = await store.createNode({ source: "test", scope: "project", label: "r4-src", content: "link to [[r4-target]] here", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });

    let refs = await edgesByKind(globalDbPath, "references");
    expect(refs).toContainEqual({ from_id: src.id, to_id: tgt.id });

    // content update without the link → storeLinks replaces rows AND edges in lockstep
    await store.updateNode(src.id, { content: "no more links" });
    refs = await edgesByKind(globalDbPath, "references");
    expect(refs.filter((e) => e.from_id === src.id).length).toBe(0);
  });

  test("getLinkedNodes reads references edges end-to-end (R5)", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    // resolved link → visible immediately (edge written at create)
    const tgt = await store.createNode({ source: "test", scope: "project", label: "r5-tgt", content: "t", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });
    const src = await store.createNode({ source: "test", scope: "project", label: "r5-src", content: "see [[r5-tgt]]", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });
    expect((await store.getLinkedNodes("project", src.id)).map((n) => n.id)).toContain(tgt.id);

    // pending label → invisible until the target exists (old target_id NULL parity), then appears
    const src2 = await store.createNode({ source: "test", scope: "project", label: "r5-src2", content: "see [[r5-later]]", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });
    expect((await store.getLinkedNodes("project", src2.id)).length).toBe(0);
    const later = await store.createNode({ source: "test", scope: "project", label: "r5-later", content: "l", summary: null, level: 0, parentIds: null, embedding: null, importance: 0.5, type: "note", metadata: null });
    expect((await store.getLinkedNodes("project", src2.id)).map((n) => n.id)).toContain(later.id);

    // content update removing the link → invisible (edge replaced in lockstep)
    await store.updateNode(src.id, { content: "clean" });
    expect((await store.getLinkedNodes("project", src.id)).length).toBe(0);
  });
});
