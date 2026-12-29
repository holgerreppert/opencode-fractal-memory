import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { runMigrations } from "../migrations";
import {
  addEdge,
  deleteEdgesForNode,
  getChildren,
  getParents,
  replaceParentEdges,
  resolveEdgeTarget,
  wouldCreateParentCycle,
} from "./node-edges";

function freshDb(): Database {
  const db = new Database(":memory:");
  runMigrations(db);
  return db;
}

function insertNode(db: Database, id: string, label?: string, parentIds?: string[]): void {
  const now = Date.now();
  db.run(
    "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [id, "project", label ?? id, "content", null, 0, parentIds ? JSON.stringify(parentIds) : null, null, now, now, 0.5, 0, null, "note", null],
  );
}

describe("node-edges queries", () => {
  test("resolveEdgeTarget matches by id OR label (backfill parity)", () => {
    const db = freshDb();
    insertNode(db, "id-1", "label-1");
    expect(resolveEdgeTarget(db, "id-1")).toBe("id-1");
    expect(resolveEdgeTarget(db, "label-1")).toBe("id-1");
    expect(resolveEdgeTarget(db, "nope")).toBeNull();
    db.close();
  });

  test("addEdge is idempotent via composite PK", () => {
    const db = freshDb();
    insertNode(db, "a");
    insertNode(db, "b");
    addEdge(db, "a", "b", "parent");
    addEdge(db, "a", "b", "parent"); // ignored
    const rows = getParents(db, "a", "parent");
    expect(rows.length).toBe(1);
    db.close();
  });

  test("both directions: children via PK, parents via reverse index", () => {
    const db = freshDb();
    insertNode(db, "child");
    insertNode(db, "parent");
    addEdge(db, "child", "parent", "parent");
    expect(getParents(db, "child").map((r) => r.to_id)).toEqual(["parent"]);
    expect(getChildren(db, "parent").map((r) => r.from_id)).toEqual(["child"]);
    db.close();
  });

  test("self-edge rejected by CHECK constraint", () => {
    const db = freshDb();
    insertNode(db, "a");
    expect(() => addEdge(db, "a", "a", "parent")).toThrow();
    db.close();
  });

  test("cycle guard REJECTS A→B when B→A already exists (fail-closed: params actually bind)", () => {
    const db = freshDb();
    insertNode(db, "A");
    insertNode(db, "B");
    // A's parent is B
    addEdge(db, "A", "B", "parent");
    // Now B tries to take A as parent → cycle
    expect(wouldCreateParentCycle(db, "B", ["A"])).toBe(true);
    // And the safe direction (A takes C) passes
    insertNode(db, "C");
    expect(wouldCreateParentCycle(db, "A", ["C"])).toBe(false);
    db.close();
  });

  test("cycle guard walks ancestors, not just direct edges (grandparent link is legal)", () => {
    const db = freshDb();
    insertNode(db, "A");
    insertNode(db, "B");
    insertNode(db, "C");
    addEdge(db, "A", "B", "parent"); // A→B
    addEdge(db, "B", "C", "parent"); // B→C
    // A adding C directly = grandparent shortcut → legal (not a cycle)
    expect(wouldCreateParentCycle(db, "A", ["C"])).toBe(false);
    // C adding A = real cycle
    expect(wouldCreateParentCycle(db, "C", ["A"])).toBe(true);
    db.close();
  });

  test("replaceParentEdges diffs: adds new, removes stale, keeps unchanged", () => {
    const db = freshDb();
    insertNode(db, "child");
    insertNode(db, "p1");
    insertNode(db, "p2");
    insertNode(db, "p3");
    addEdge(db, "child", "p1", "parent");
    addEdge(db, "child", "p2", "parent");

    const before = db.query("SELECT created_at FROM node_edges WHERE from_id = 'child' AND to_id = 'p1'").get() as { created_at: number };

    replaceParentEdges(db, "child", ["p1", "p3"]); // p2 removed, p3 added, p1 kept
    const rows = getParents(db, "child", "parent").map((r) => r.to_id).sort();
    expect(rows).toEqual(["p1", "p3"]);

    const after = db.query("SELECT created_at FROM node_edges WHERE from_id = 'child' AND to_id = 'p1'").get() as { created_at: number };
    expect(after.created_at).toBe(before.created_at); // unchanged edge preserved
    db.close();
  });

  test("replaceParentEdges throws on cycle (guard inside the write path)", () => {
    const db = freshDb();
    insertNode(db, "A");
    insertNode(db, "B");
    addEdge(db, "A", "B", "parent"); // A's parent = B
    expect(() => replaceParentEdges(db, "B", ["A"])).toThrow(/cycle/);
    db.close();
  });

  test("replaceParentEdges([]) clears all parent edges of the child", () => {
    const db = freshDb();
    insertNode(db, "child");
    insertNode(db, "p1");
    addEdge(db, "child", "p1", "parent");
    replaceParentEdges(db, "child", []);
    expect(getParents(db, "child", "parent").length).toBe(0);
    db.close();
  });

  test("replaceParentEdges skips unresolved labels and self references", () => {
    const db = freshDb();
    insertNode(db, "child", "child-label");
    insertNode(db, "real-parent", "parent-label");
    replaceParentEdges(db, "child", ["parent-label", "ghost-label", "child"]);
    expect(getParents(db, "child", "parent").map((r) => r.to_id)).toEqual(["real-parent"]);
    db.close();
  });

  test("deleteEdgesForNode removes edges in BOTH directions", () => {
    const db = freshDb();
    insertNode(db, "parent");
    insertNode(db, "child");
    addEdge(db, "child", "parent", "parent");
    expect(deleteEdgesForNode(db, "parent")).toBe(1);
    expect(getParents(db, "child").length).toBe(0);
    expect(getChildren(db, "parent").length).toBe(0);
    db.close();
  });
});
