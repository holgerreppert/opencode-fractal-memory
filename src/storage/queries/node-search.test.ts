import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { runMigrations } from "../migrations";
import { querySearchText, querySearchBM25 } from "./node-search";

/**
 * tagsFilter on the SQL search path (querySearchText/querySearchBM25) must be
 * EXACT JSON-array membership — the old `tags LIKE '%tag%'` matched substrings
 * (filter "memory" hit tag "memory-tool") and was case-insensitive, disagreeing
 * with the JS intersection path (storage/search.ts matchesTagsFilter).
 */
function setup() {
  const db = new Database(":memory:");
  runMigrations(db);

  function insert(id: string, tags: string[] | null, rawTags?: string) {
    const now = Date.now();
    db.run(
      `INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, embedding_blob, created_at, updated_at, importance, access_count, last_accessed, type, metadata, sticky, confidence, last_verified, usefulness_score, category, expires_at, project_name, tags)
       VALUES (?, 'project', ?, ?, NULL, 0, NULL, NULL, NULL, ?, ?, 0.5, 0, NULL, 'note', NULL, 0, 0.5, NULL, 0, NULL, NULL, 'test-project', ?)`,
      [id, `label-${id}`, `content ${id}`, now, now, rawTags !== undefined ? rawTags : (tags ? JSON.stringify(tags) : null)],
    );
    if (tags) {
      for (const t of tags) {
        db.run("INSERT INTO bm25_index (term, node_id, frequency, scope) VALUES (?, ?, 1, 'project')", [t, id]);
      }
    }
  }

  return { db, insert };
}

describe("querySearchText tagsFilter (exact match)", () => {
  test("substring tag must not match", () => {
    const { db, insert } = setup();
    insert("n1", ["memory-tool"]);
    insert("n2", ["memory"]);

    const ids = querySearchText(db, "project", "content", 10, "test-project", { tagsFilter: ["memory"] }).map(r => r.node.id);
    expect(ids).toContain("n2");
    expect(ids).not.toContain("n1");
  });

  test("exact tag matches", () => {
    const { db, insert } = setup();
    insert("n1", ["memory-tool"]);

    const ids = querySearchText(db, "project", "content", 10, "test-project", { tagsFilter: ["memory-tool"] }).map(r => r.node.id);
    expect(ids).toContain("n1");
  });

  test("intersection requires ALL tags", () => {
    const { db, insert } = setup();
    insert("n1", ["alpha", "beta"]);
    insert("n2", ["alpha"]);

    const both = querySearchText(db, "project", "content", 10, "test-project", { tagsFilter: ["alpha", "beta"] }).map(r => r.node.id);
    expect(both).toContain("n1");
    expect(both).not.toContain("n2");

    const one = querySearchText(db, "project", "content", 10, "test-project", { tagsFilter: ["alpha"] }).map(r => r.node.id);
    expect(one).toContain("n1");
    expect(one).toContain("n2");
  });

  test("case-sensitive exact semantics (matches JS path)", () => {
    const { db, insert } = setup();
    insert("n1", ["alpha"]);

    const ids = querySearchText(db, "project", "content", 10, "test-project", { tagsFilter: ["Alpha"] }).map(r => r.node.id);
    expect(ids).not.toContain("n1");
  });

  test("NULL or malformed tags fail the filter without crashing", () => {
    const { db, insert } = setup();
    insert("n-null", null);
    insert("n-bad", undefined as unknown as string[], "{not json");
    insert("n-ok", ["alpha"]);

    const ids = querySearchText(db, "project", "content", 10, "test-project", { tagsFilter: ["alpha"] }).map(r => r.node.id);
    expect(ids).toContain("n-ok");
    expect(ids).not.toContain("n-null");
    expect(ids).not.toContain("n-bad");
  });
});

describe("querySearchBM25 tagsFilter (exact match)", () => {
  test("substring tag must not match; exact matches", () => {
    const { db, insert } = setup();
    insert("b1", ["memory-tool"]);
    insert("b2", ["memory"]);
    // Both nodes match the TERM "memory" — only the tags filter may differ.
    db.run("INSERT INTO bm25_index (term, node_id, frequency, scope) VALUES ('memory', 'b1', 1, 'project')");

    const sub = querySearchBM25(db, "project", ["memory"], 10, "test-project", { tagsFilter: ["memory"] }).map(r => r.node.id);
    expect(sub).toContain("b2");
    expect(sub).not.toContain("b1");

    const exact = querySearchBM25(db, "project", ["memory"], 10, "test-project", { tagsFilter: ["memory-tool"] }).map(r => r.node.id);
    expect(exact).toContain("b1");
    expect(exact).not.toContain("b2");
  });

  test("no tagsFilter returns all term matches", () => {
    const { db, insert } = setup();
    insert("b1", ["memory-tool"]);
    insert("b2", ["memory"]);
    db.run("INSERT INTO bm25_index (term, node_id, frequency, scope) VALUES ('memory', 'b1', 1, 'project')");

    const ids = querySearchBM25(db, "project", ["memory"], 10, "test-project").map(r => r.node.id);
    expect(ids).toContain("b1");
    expect(ids).toContain("b2");
  });
});
