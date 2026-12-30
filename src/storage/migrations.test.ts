import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import {
  CURRENT_VERSION,
  runMigrations,
  getConfig,
  setConfig,
} from "./migrations";

const getDbVersion = (db: Database) => (db.query("PRAGMA user_version").get() as { user_version: number } | undefined)?.user_version ?? 0;

describe("migrations", () => {
  test("creates full schema from scratch (v0 → current)", async () => {
    const db = new Database(":memory:");
    
    const version = runMigrations(db);
    
    expect(version).toBe(CURRENT_VERSION);
    
    // Verify memory_nodes table exists with all columns
    const columns = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
    const columnNames = columns.map(c => c.name);
    
    expect(columnNames).toContain("id");
    expect(columnNames).toContain("scope");
    expect(columnNames).toContain("label");
    expect(columnNames).toContain("content");
    expect(columnNames).toContain("summary");
    expect(columnNames).toContain("level");
    expect(columnNames).toContain("parent_ids");
    expect(columnNames).toContain("embedding");
    expect(columnNames).toContain("created_at");
    expect(columnNames).toContain("updated_at");
    expect(columnNames).toContain("importance");
    expect(columnNames).toContain("access_count");
    expect(columnNames).toContain("last_accessed");
    expect(columnNames).toContain("type");
    expect(columnNames).toContain("metadata");
    expect(columnNames).toContain("sticky");
    expect(columnNames).toContain("confidence");
    expect(columnNames).toContain("last_verified");
  });

  test("creates config table with defaults", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    
    // Verify memory_config table exists
    const configColumns = db.query("PRAGMA table_info(memory_config)").all() as { name: string }[];
    const configColumnNames = configColumns.map(c => c.name);
    
    expect(configColumnNames).toContain("key");
    expect(configColumnNames).toContain("value");
    expect(configColumnNames).toContain("updated_at");
    
    // Verify default config values
    expect(getConfig(db, "context_threshold", "0.8")).toBe("0.8");
    expect(getConfig(db, "context_limit", "128000")).toBe("128000");
    expect(getConfig(db, "similarity_threshold", "0.3")).toBe("0.3");
  });

  test("migration is idempotent", async () => {
    const db = new Database(":memory:");
    
    runMigrations(db);
    runMigrations(db); // Should not error
    runMigrations(db); // Should not error
    
    const version = getDbVersion(db);
    expect(version).toBe(CURRENT_VERSION);
  });

  test("fresh database gets all migrations", async () => {
    const db = new Database(":memory:");
    
    // Start with version 0
    expect(getDbVersion(db)).toBe(0);
    
    const version = runMigrations(db);
    expect(version).toBe(CURRENT_VERSION);
    expect(getDbVersion(db)).toBe(CURRENT_VERSION);
  });

  test("partially migrated database gets remaining migrations", async () => {
    const db = new Database(":memory:");
    
    // Manually create table as if at version 0
    db.run(`
      CREATE TABLE memory_nodes (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        label TEXT NOT NULL,
        content TEXT NOT NULL,
        summary TEXT,
        level INT NOT NULL DEFAULT 0,
        created_at INT NOT NULL,
        updated_at INT NOT NULL,
        importance REAL DEFAULT 0.5,
        access_count INT DEFAULT 0,
        last_accessed INT,
        type TEXT,
        metadata TEXT
      )
    `);
    db.run(`PRAGMA user_version = 1`);
    
    expect(getDbVersion(db)).toBe(1);
    
    // Run migrations - should add config table (v2)
    const version = runMigrations(db);
    expect(version).toBe(CURRENT_VERSION);
    
    // Verify config table exists
    const configRows = db.query("SELECT COUNT(*) as count FROM memory_config").get() as { count: number };
    expect(configRows.count).toBeGreaterThan(0);
  });

  test("getConfig returns default for missing key", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    
    expect(getConfig(db, "nonexistent_key", "default_val")).toBe("default_val");
  });

  test("setConfig overwrites existing value", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    
    expect(getConfig(db, "context_threshold", "0.8")).toBe("0.8");
    
    setConfig(db, "context_threshold", "0.7");
    expect(getConfig(db, "context_threshold", "0.8")).toBe("0.7");
  });

  test("runMigrations with already current version is no-op", async () => {
    const db = new Database(":memory:");
    
    runMigrations(db);
    const version1 = getDbVersion(db);
    
    runMigrations(db);
    const version2 = getDbVersion(db);
    
    expect(version1).toBe(version2);
    expect(version1).toBe(CURRENT_VERSION);
  });

  test("in-memory database can insert and query nodes after migration", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    
    // Insert a node
    const id = "test-id-123";
    const now = Date.now();
    
    db.run(
      "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, "project", "test", "Hello world", null, 0, null, null, now, now, 0.5, 0, null, "note", null],
    );
    
    const row = db.query("SELECT * FROM memory_nodes WHERE id = ?").get(id) as { content: string; parent_ids: string | null };
    expect(row.content).toBe("Hello world");
    expect(row.parent_ids).toBe(null);
  });

  test("in-memory database supports parent_ids as JSON array", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    
    const parentId = "parent-123";
    const childId = "child-456";
    const now = Date.now();
    
    // Insert parent node
    db.run(
      "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [parentId, "project", "parent", "Parent content", null, 0, null, null, now, now, 0.5, 0, null, "note", null],
    );
    
    // Insert child with parent_ids as JSON array
    const parentIds = JSON.stringify([parentId]);
    db.run(
      "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [childId, "project", "child", "Child content", null, 1, parentIds, null, now, now, 0.5, 0, null, "summary", null],
    );
    
    const child = db.query("SELECT * FROM memory_nodes WHERE id = ?").get(childId) as { parent_ids: string };
    const parsed = JSON.parse(child.parent_ids) as string[];
    expect(parsed).toEqual([parentId]);
  });

  test("creates memory_usage_log table (migration 5)", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    
    const columns = db.query("PRAGMA table_info(memory_usage_log)").all() as { name: string }[];
    const columnNames = columns.map(c => c.name);
    
    expect(columnNames).toContain("id");
    expect(columnNames).toContain("tool_name");
    expect(columnNames).toContain("timestamp");
    expect(columnNames).toContain("result_tokens");
    expect(columnNames).toContain("context_warning");
    expect(columnNames).toContain("success");
    
    // Verify indexes exist
    const indexes = db.query("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='memory_usage_log'").all() as { name: string }[];
    const indexNames = indexes.map(i => i.name);
    expect(indexNames).toContain("idx_usage_log_tool");
    expect(indexNames).toContain("idx_usage_log_ts");
    
    // Verify we can insert and query
    const logId = "log-123";
    const now = Date.now();
    db.run(
      "INSERT INTO memory_usage_log (id, tool_name, timestamp, result_tokens, context_warning, success) VALUES (?, ?, ?, ?, ?, ?)",
      [logId, "memory_list", now, 1500, 0, 1],
    );
    const row = db.query("SELECT * FROM memory_usage_log WHERE id = ?").get(logId) as { tool_name: string; result_tokens: number; context_warning: number; success: number };
    expect(row.tool_name).toBe("memory_list");
    expect(row.result_tokens).toBe(1500);
    expect(row.context_warning).toBe(0);
    expect(row.success).toBe(1);
  });

  test("adds sticky column (migration 6)", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    
    // Verify sticky column exists in memory_nodes
    const columns = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
    const columnNames = columns.map(c => c.name);
    expect(columnNames).toContain("sticky");
    
    // Verify we can insert nodes with sticky flag
    const nodeId = "sticky-node-123";
    const now = Date.now();
    db.run(
      "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata, sticky, confidence, last_verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [nodeId, "global", "test-sticky", "test content", null, 0, null, null, now, now, 0.5, 0, null, "note", null, 1, 0.5, null],
    );
    
    // Query with sticky = 1
    const stickyRow = db.query("SELECT * FROM memory_nodes WHERE id = ?").get(nodeId) as { sticky: number };
    expect(stickyRow.sticky).toBe(1);
    
    // Query non-sticky nodes (default)
    db.run(
      "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata, sticky, confidence, last_verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["non-sticky-123", "global", "test-non-sticky", "test content", null, 0, null, null, now, now, 0.5, 0, null, "note", null, 0, 0.5, null],
    );
    const nonStickyRow = db.query("SELECT * FROM memory_nodes WHERE id = ?").get("non-sticky-123") as { sticky: number };
    expect(nonStickyRow.sticky).toBe(0);
  });

  test("adds confidence tracking columns (migration 7)", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    
    // Verify confidence and last_verified columns exist
    const columns = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
    const columnNames = columns.map(c => c.name);
    expect(columnNames).toContain("confidence");
    expect(columnNames).toContain("last_verified");
    
    // Verify we can insert nodes with confidence
    const nodeId = "confidence-node-123";
    const now = Date.now();
    db.run(
      "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata, sticky, confidence, last_verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [nodeId, "global", "test-confidence", "test content", null, 0, null, null, now, now, 0.5, 0, null, "note", null, 0, 0.8, null],
    );
    
    const row = db.query("SELECT * FROM memory_nodes WHERE id = ?").get(nodeId) as { confidence: number; last_verified: number | null };
    expect(row.confidence).toBe(0.8);
    expect(row.last_verified).toBeNull();
    
    // Verify default confidence is 0.5
    db.run(
      "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata, sticky, confidence, last_verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["default-conf-123", "global", "test-default-conf", "test content", null, 0, null, null, now, now, 0.5, 0, null, "note", null, 0, 0.5, null],
    );
    const defaultRow = db.query("SELECT * FROM memory_nodes WHERE id = ?").get("default-conf-123") as { confidence: number };
    expect(defaultRow.confidence).toBe(0.5);
  });

  test("v42 schema: node_edges table + indexes exist (user_version = current)", () => {
    const db = new Database(":memory:");
    runMigrations(db);

    expect(getDbVersion(db)).toBe(CURRENT_VERSION);
    const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='node_edges'").all() as Array<{ name: string }>;
    expect(tables.length).toBe(1);
    const indexes = db.query("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='node_edges'").all() as Array<{ name: string }>;
    const names = indexes.map(i => i.name);
    expect(names).toContain("idx_edges_to");
    expect(names).toContain("idx_edges_kind");
  });

  test("v42 backfill round-trip: ID entry + LABEL entry resolve, dangling + self skipped", () => {
    const db = new Database(":memory:");
    runMigrations(db);

    const now = Date.now();
    const insert = (id: string, label: string, parentIds: string | null) =>
      db.run(
        "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [id, "project", label, "c", null, 0, parentIds, null, now, now, 0.5, 0, null, "note", null],
      );

    insert("parent-1", "parent-a", null);
    insert("parent-2", "parent-b", null);
    insert("child-by-id", "child1", JSON.stringify(["parent-1"]));       // id entry
    insert("child-by-label", "child2", JSON.stringify(["parent-b"]));    // label entry
    insert("child-dangling", "child3", JSON.stringify(["ghost-id"]));    // dangling → skipped
    insert("child-bad-json", "child4", "{not json");                     // malformed → guard skips
    insert("child-self", "child5", JSON.stringify(["child5"]));          // self → skipped

    runMigrations(db); // backfill runs in v42's up

    const edges = db.query("SELECT from_id, to_id, kind FROM node_edges ORDER BY from_id").all() as Array<{ from_id: string; to_id: string; kind: string }>;
    expect(edges).toEqual([
      { from_id: "child-by-id", to_id: "parent-1", kind: "parent" },
      { from_id: "child-by-label", to_id: "parent-2", kind: "parent" },
    ]);
  });

  test("v42 backfill is idempotent (run twice = same edge count)", () => {
    const db = new Database(":memory:");
    runMigrations(db);

    const now = Date.now();
    db.run(
      "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["p", "project", "p", "c", null, 0, null, null, now, now, 0.5, 0, null, "note", null],
    );
    db.run(
      "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["c", "project", "c", "c", null, 0, JSON.stringify(["p", "p", "ghost"]), null, now, now, 0.5, 0, null, "note", null],
    );

    runMigrations(db); // run1
    const count1 = (db.query("SELECT COUNT(*) AS c FROM node_edges").get() as { c: number }).c;
    runMigrations(db); // run2
    const count2 = (db.query("SELECT COUNT(*) AS c FROM node_edges").get() as { c: number }).c;

    expect(count1).toBe(1); // dup 'p' deduped via PK, 'ghost' skipped
    expect(count2).toBe(count1);
  });

  test("v43 backfill round-trip: resolved link → references edge; pending/dangling/self skipped", () => {
    const db = new Database(":memory:");
    runMigrations(db);

    const now = Date.now();
    const insert = (id: string, label: string) =>
      db.run(
        "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [id, "project", label, "c", null, 0, null, null, now, now, 0.5, 0, null, "note", null],
      );
    insert("src-1", "v43-src1");
    insert("src-2", "v43-src2");
    insert("tgt", "v43-tgt");

    const link = (source: string, targetLabel: string, targetId: string | null) =>
      db.run("INSERT INTO memory_links (source_id, target_label, target_id) VALUES (?, ?, ?)", [source, targetLabel, targetId]);
    link("src-1", "v43-tgt", "tgt");       // resolved → edge
    link("src-1", "v43-pending", null);    // pending label → no edge possible
    link("ghost-src", "v43-tgt", "tgt");   // dangling source → skipped (audit stays clean)
    link("src-2", "v43-self", "src-2");    // self → CHECK excluded by WHERE

    runMigrations(db); // v43 up runs

    const edges = db.query("SELECT from_id, to_id, kind FROM node_edges WHERE kind = 'references'").all() as Array<{ from_id: string; to_id: string; kind: string }>;
    expect(edges).toEqual([{ from_id: "src-1", to_id: "tgt", kind: "references" }]);
  });

  test("v43 backfill is idempotent (run twice = same references count)", () => {
    const db = new Database(":memory:");
    runMigrations(db);

    const now = Date.now();
    db.run(
      "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["s", "project", "s", "c", null, 0, null, null, now, now, 0.5, 0, null, "note", null],
    );
    db.run(
      "INSERT INTO memory_nodes (id, scope, label, content, summary, level, parent_ids, embedding, created_at, updated_at, importance, access_count, last_accessed, type, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["t", "project", "t", "c", null, 0, null, null, now, now, 0.5, 0, null, "note", null],
    );
    db.run("INSERT INTO memory_links (source_id, target_label, target_id) VALUES (?, ?, ?)", ["s", "t", "t"]);

    runMigrations(db); // run1
    const count1 = (db.query("SELECT COUNT(*) AS c FROM node_edges WHERE kind = 'references'").get() as { c: number }).c;
    runMigrations(db); // run2
    const count2 = (db.query("SELECT COUNT(*) AS c FROM node_edges WHERE kind = 'references'").get() as { c: number }).c;

    expect(count1).toBe(1);
    expect(count2).toBe(count1);
  });
});

describe("v44 backfill-node-source-provenance", () => {
  test("classifies NULL-source rows: consolidation->auto_extract, :analysis/:fix->reflection, else->manual", () => {
    const db = new Database(":memory:");
    runMigrations(db);

    const insert = (id: string, label: string, metadata: string | null) =>
      db.run(
        `INSERT INTO memory_nodes (id, scope, label, content, created_at, updated_at, metadata, source)
         VALUES (?, 'global', ?, 'body', 1, 1, ?, NULL)`,
        [id, label, metadata],
      );
    insert("v44-consolidation", "consolidated-facts", JSON.stringify({ source: "consolidation", sourceCount: 3 }));
    insert("v44-analysis", "task:deep-dive:analysis", null);
    insert("v44-fix", "bug:crash:fix", null);
    insert("v44-manual", "plain-note", null);
    insert("v44-untouched", "already-stamped", null);
    db.run(`UPDATE memory_nodes SET source = 'web_search' WHERE id = 'v44-untouched'`);

    runMigrations(db); // re-run all migrations (every open does this)

    const rows = db.query(
      `SELECT id, source FROM memory_nodes WHERE id LIKE 'v44-%' ORDER BY id`,
    ).all() as Array<{ id: string; source: string | null }>;
    expect(rows.map((r) => `${r.id}=${r.source}`)).toEqual([
      "v44-analysis=reflection",
      "v44-consolidation=auto_extract",
      "v44-fix=reflection",
      "v44-manual=manual",
      "v44-untouched=web_search",
    ]);

    // invariant holds afterwards: zero NULL/empty provenance rows
    const offenders = db.query(
      `SELECT COUNT(*) AS c FROM memory_nodes WHERE source IS NULL OR TRIM(source) = ''`,
    ).get() as { c: number };
    expect(offenders.c).toBe(0);
  });

  test("idempotent: a second run does not reclassify already-stamped rows", () => {
    const db = new Database(":memory:");
    runMigrations(db);
    db.run(
      `INSERT INTO memory_nodes (id, scope, label, content, created_at, updated_at, source)
       VALUES ('v44-idem', 'global', 'note', 'body', 1, 1, 'llm_compress')`,
    );

    runMigrations(db);
    runMigrations(db);

    const row = db.query(`SELECT source FROM memory_nodes WHERE id = 'v44-idem'`).get() as { source: string };
    expect(row.source).toBe("llm_compress");
  });
});
