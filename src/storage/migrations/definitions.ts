import { Database } from "bun:sqlite";

const SUPERTYPE_BACKFILL: Record<string, string> = {
  concept: "declarative",
  fact: "declarative",
  knowledge: "declarative",
  architecture: "declarative",
  convention: "declarative",
  research: "declarative",
  lesson: "procedural",
  howto: "procedural",
  skill: "procedural",
  playbook: "procedural",
  event: "experiential",
  note: "experiential",
  session: "experiential",
  task: "experiential",
  plan: "experiential",
  exploration: "experiential",
  "debug-investigation": "experiential",
  improvement: "experiential",
  review: "experiential",
  bug: "experiential",
  summary: "meta",
  core: "meta",
  fix: "meta",
};

export type Migration = {
  version: number;
  name: string;
  up: (db: Database) => void;
};

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "create-table",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS memory_nodes (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          label TEXT NOT NULL,
          content TEXT NOT NULL,
          summary TEXT,
          level INT NOT NULL DEFAULT 0,
          parent_ids TEXT,
          embedding TEXT,
          created_at INT NOT NULL,
          updated_at INT NOT NULL,
          importance REAL DEFAULT 0.5,
          access_count INT DEFAULT 0,
          last_accessed INT,
          type TEXT,
          metadata TEXT
        )
      `);

      db.run(`CREATE INDEX IF NOT EXISTS idx_nodes_scope ON memory_nodes(scope)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_nodes_level ON memory_nodes(level)`);
      try {
        db.run(`CREATE INDEX IF NOT EXISTS idx_nodes_parent ON memory_nodes(parent_ids)`);
      } catch { /* index might already exist */ }
    },
  },
  {
    version: 2,
    name: "add-parent-ids-embedding",
    up: (db) => {
      try {
        const tableInfo = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
        const existingColumns = new Set(tableInfo.map(c => c.name));

        if (existingColumns.size > 0) {
          if (!existingColumns.has("parent_ids")) {
            db.run("ALTER TABLE memory_nodes ADD COLUMN parent_ids TEXT");
          }
          if (!existingColumns.has("embedding")) {
            db.run("ALTER TABLE memory_nodes ADD COLUMN embedding TEXT");
          }
        }
      } catch { /* table may not exist yet — v1 will create it */ }
    },
  },
  {
    version: 3,
    name: "add-config-table",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS memory_config (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INT NOT NULL
        )
      `);

      const now = Date.now();

      db.run(
        "INSERT OR IGNORE INTO memory_config (key, value, updated_at) VALUES (?, ?, ?)",
        ["context_threshold", "0.8", now],
      );
      db.run(
        "INSERT OR IGNORE INTO memory_config (key, value, updated_at) VALUES (?, ?, ?)",
        ["context_limit", "128000", now],
      );
      db.run(
        "INSERT OR IGNORE INTO memory_config (key, value, updated_at) VALUES (?, ?, ?)",
        ["similarity_threshold", "0.3", now],
      );
    },
  },
  {
    version: 5,
    name: "add-usage-log-table",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS memory_usage_log (
          id TEXT PRIMARY KEY,
          tool_name TEXT NOT NULL,
          timestamp INT NOT NULL,
          result_tokens INT DEFAULT 0,
          context_warning INT DEFAULT 0,
          success INT DEFAULT 1,
          duration_ms INT DEFAULT 0
        )
      `);

      db.run(`CREATE INDEX IF NOT EXISTS idx_usage_log_tool ON memory_usage_log(tool_name)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_usage_log_ts ON memory_usage_log(timestamp)`);
    },
  },
  {
    version: 6,
    name: "add-sticky-column",
    up: (db) => {
      try {
        const tableInfo = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
        const existingColumns = new Set(tableInfo.map(c => c.name));

        if (existingColumns.size > 0 && !existingColumns.has("sticky")) {
          db.run("ALTER TABLE memory_nodes ADD COLUMN sticky INT DEFAULT 0");
        }
      } catch { /* table may not exist yet — v1 will create it */ }
    },
  },
  {
    version: 7,
    name: "add-confidence-tracking",
    up: (db) => {
      try {
        const tableInfo = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
        const existingColumns = new Set(tableInfo.map(c => c.name));

        if (existingColumns.size > 0) {
          if (!existingColumns.has("confidence")) {
            db.run("ALTER TABLE memory_nodes ADD COLUMN confidence REAL DEFAULT 0.5");
          }
          if (!existingColumns.has("last_verified")) {
            db.run("ALTER TABLE memory_nodes ADD COLUMN last_verified INT");
          }
        }
      } catch { /* table may not exist yet — v1 will create it */ }
    },
  },
  {
    version: 8,
    name: "add-memory-links",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS memory_links (
          source_id TEXT NOT NULL,
          target_label TEXT NOT NULL,
          target_id TEXT,
          PRIMARY KEY (source_id, target_label)
        )
      `);

      db.run(`CREATE INDEX IF NOT EXISTS idx_links_source ON memory_links(source_id)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_links_target ON memory_links(target_label)`);
    },
  },
  {
    version: 9,
    name: "add-binary-embeddings-and-bm25-index",
    up: (db) => {
      try {
        const tableInfo = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
        const existingColumns = new Set(tableInfo.map(c => c.name));

        if (existingColumns.size > 0 && !existingColumns.has("embedding_blob")) {
          db.run("ALTER TABLE memory_nodes ADD COLUMN embedding_blob BLOB");
        }
      } catch { /* table may not exist yet */ }

      db.run(`
        CREATE TABLE IF NOT EXISTS bm25_index (
          term TEXT NOT NULL,
          node_id TEXT NOT NULL,
          frequency INT NOT NULL DEFAULT 1,
          scope TEXT NOT NULL,
          PRIMARY KEY (term, node_id)
        )
      `);

      db.run(`CREATE INDEX IF NOT EXISTS idx_bm25_term ON bm25_index(term)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_bm25_node ON bm25_index(node_id)`);

      db.run(`
        CREATE TABLE IF NOT EXISTS bm25_doc_stats (
          node_id TEXT PRIMARY KEY,
          token_count INT NOT NULL DEFAULT 0,
          scope TEXT NOT NULL
        )
      `);
    },
  },
  {
    version: 10,
    name: "add-injection-metrics",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS injection_metrics (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          timestamp INT NOT NULL,
          injected_node_count INT NOT NULL DEFAULT 0,
          injected_tokens INT NOT NULL DEFAULT 0,
          injection_mode TEXT,
          query_text TEXT,
          tool_calls INT NOT NULL DEFAULT 0,
          memory_tools_used TEXT,
          referenced_nodes TEXT,
          effectiveness_score REAL,
          task_description TEXT
        )
      `);

      db.run(`CREATE INDEX IF NOT EXISTS idx_injection_session ON injection_metrics(session_id)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_injection_ts ON injection_metrics(timestamp)`);
    },
  },
  {
    version: 12,
    name: "add-tool-call-duration",
    up: (db) => {
      try {
        db.run(`ALTER TABLE agent_tool_calls ADD COLUMN duration_ms REAL`);
      } catch  {
        // Column may already exist
      }
    },
  },
  {
    version: 13,
    name: "add-injection-feedback",
    up: (db) => {
      try {
        db.run(`ALTER TABLE injection_metrics ADD COLUMN injection_upvotes INT DEFAULT 0`);
        db.run(`ALTER TABLE injection_metrics ADD COLUMN injection_downvotes INT DEFAULT 0`);
        db.run(`ALTER TABLE injection_metrics ADD COLUMN task_outcome TEXT`);
        db.run(`ALTER TABLE injection_metrics ADD COLUMN needed_nodes TEXT`);
      } catch  {
        // Columns may already exist
      }
    },
  },
  {
    version: 14,
    name: "add-agent-tool-tracking",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS agent_tool_calls (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          timestamp INT NOT NULL,
          tool_name TEXT NOT NULL,
          args_json TEXT,
          output_preview TEXT,
          success INTEGER,
          duration_ms INTEGER,
          tool_category TEXT,
          file_path TEXT,
          command TEXT
        )
      `);

      db.run(`CREATE INDEX IF NOT EXISTS idx_agent_tool_session ON agent_tool_calls(session_id)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_agent_tool_name ON agent_tool_calls(tool_name)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_agent_tool_ts ON agent_tool_calls(timestamp)`);

      db.run(`
        CREATE TABLE IF NOT EXISTS session_metrics (
          session_id TEXT PRIMARY KEY,
          started_at INT NOT NULL,
          ended_at INT,
          total_tool_calls INT DEFAULT 0,
          file_reads INT DEFAULT 0,
          file_edits INT DEFAULT 0,
          bash_commands INT DEFAULT 0,
          memory_tools INT DEFAULT 0,
          failed_tools INT DEFAULT 0,
          unique_files_touched TEXT,
          injection_count INT DEFAULT 0,
          injected_tokens INT DEFAULT 0,
          task_description TEXT,
          status TEXT DEFAULT 'active'
        )
      `);

      db.run(`CREATE INDEX IF NOT EXISTS idx_session_started ON session_metrics(started_at)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_session_status ON session_metrics(status)`);
    },
  },
  {
    version: 16,
    name: "add-pending-injections",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS pending_injections (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          node_id TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT 'global',
          source TEXT DEFAULT 'management',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          processed INTEGER NOT NULL DEFAULT 0
        )
      `);
      db.run(`CREATE INDEX IF NOT EXISTS idx_pending_injections_processed ON pending_injections(processed)`);
    },
  },
  {
    version: 15,
    name: "add-usefulness-scores",
    up: (db) => {
      try {
        const tableInfo = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
        const existingColumns = new Set(tableInfo.map(c => c.name));

        if (existingColumns.size > 0) {
          if (!existingColumns.has("usefulness_score")) {
            db.run("ALTER TABLE memory_nodes ADD COLUMN usefulness_score REAL DEFAULT 0");
          }
          if (!existingColumns.has("times_used")) {
            db.run("ALTER TABLE memory_nodes ADD COLUMN times_used INT DEFAULT 0");
          }
          if (!existingColumns.has("times_helpful")) {
            db.run("ALTER TABLE memory_nodes ADD COLUMN times_helpful INT DEFAULT 0");
          }
        }
      } catch { /* table may not exist yet */ }
    },
  },
  {
    version: 17,
    name: "add-composite-index",
    up: (db) => {
      db.run("CREATE INDEX IF NOT EXISTS idx_nodes_scope_level_importance_created ON memory_nodes(scope, level, importance DESC, created_at DESC)");
    },
  },
  {
    version: 18,
    name: "add-playbooks",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS playbooks (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT 'project',
          steps TEXT NOT NULL,
          triggers TEXT NOT NULL DEFAULT '[]',
          execution_count INT NOT NULL DEFAULT 0,
          avg_duration_ms REAL,
          last_executed_at INT,
          created_at INT NOT NULL,
          updated_at INT NOT NULL,
          source_session_id TEXT,
          tags TEXT NOT NULL DEFAULT '[]'
        )
      `);

      db.run(`CREATE INDEX IF NOT EXISTS idx_playbooks_scope ON playbooks(scope)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_playbooks_name ON playbooks(name)`);

      db.run(`
        CREATE TABLE IF NOT EXISTS playbook_steps (
          id TEXT PRIMARY KEY,
          playbook_id TEXT NOT NULL,
          step_index INT NOT NULL,
          tool_name TEXT NOT NULL,
          description TEXT NOT NULL,
          params TEXT NOT NULL DEFAULT '{}',
          expected_outcome TEXT,
          critical INT NOT NULL DEFAULT 0,
          FOREIGN KEY (playbook_id) REFERENCES playbooks(id) ON DELETE CASCADE
        )
      `);

      db.run(`CREATE INDEX IF NOT EXISTS idx_playbook_steps_pb ON playbook_steps(playbook_id)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_playbook_steps_tool ON playbook_steps(tool_name)`);
    },
  },
  {
    version: 19,
    name: "add-ttl",
    up: (db) => {
      try {
        db.run("ALTER TABLE memory_nodes ADD COLUMN ttl_days INT");
      } catch { /* column may already exist */ }
      try {
        db.run("ALTER TABLE memory_nodes ADD COLUMN expires_at INT");
      } catch { /* column may already exist */ }
    },
  },
  {
    version: 20,
    name: "add-duration-ms",
    up: (db) => {
      try {
        db.run("ALTER TABLE memory_usage_log ADD COLUMN duration_ms INT DEFAULT 0");
      } catch { /* column may already exist */ }
    },
  },
  {
    version: 21,
    name: "add-project-name",
    up: (db) => {
      try {
        db.run("ALTER TABLE memory_nodes ADD COLUMN project_name TEXT");
      } catch { /* column may already exist */ }
      try {
        db.run("ALTER TABLE bm25_index ADD COLUMN project_name TEXT");
      } catch { /* column may already exist */ }
      try {
        db.run("ALTER TABLE bm25_doc_stats ADD COLUMN project_name TEXT");
      } catch { /* column may already exist */ }
      try {
        db.run("ALTER TABLE playbooks ADD COLUMN project_name TEXT");
      } catch { /* column may already exist */ }
    },
  },
  {
    version: 22,
    name: "add-temporal-edges",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS temporal_edges (
          id TEXT PRIMARY KEY,
          source_node_id TEXT NOT NULL,
          target_node_id TEXT NOT NULL,
          edge_type TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT 'project',
          created_at INT NOT NULL,
          confidence REAL DEFAULT 1.0,
          metadata TEXT
        )
      `);
      db.run("CREATE INDEX IF NOT EXISTS idx_temp_edges_source ON temporal_edges(source_node_id)");
      db.run("CREATE INDEX IF NOT EXISTS idx_temp_edges_target ON temporal_edges(target_node_id)");
      db.run("CREATE INDEX IF NOT EXISTS idx_temp_edges_type ON temporal_edges(edge_type)");
      db.run("CREATE INDEX IF NOT EXISTS idx_temp_edges_scope ON temporal_edges(scope)");
    },
  },
  {
    version: 23,
    name: "add-category-column",
    up: (db) => {
      try {
        const tableInfo = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
        const existingColumns = new Set(tableInfo.map(c => c.name));
        if (!existingColumns.has("category")) {
          db.run("ALTER TABLE memory_nodes ADD COLUMN category TEXT");
          db.run("CREATE INDEX IF NOT EXISTS idx_nodes_category ON memory_nodes(category)");
        }
      } catch { /* table may not exist yet */ }
    },
  },
  {
    version: 24,
    name: "add-injection-quality-columns",
    up: (db) => {
      try {
        const tableInfo = db.query("PRAGMA table_info(injection_metrics)").all() as { name: string }[];
        const existing = new Set(tableInfo.map(c => c.name));
        if (!existing.has("pre_rerank_ids")) db.run("ALTER TABLE injection_metrics ADD COLUMN pre_rerank_ids TEXT");
        if (!existing.has("post_rerank_ids")) db.run("ALTER TABLE injection_metrics ADD COLUMN post_rerank_ids TEXT");
        if (!existing.has("rerank_scores")) db.run("ALTER TABLE injection_metrics ADD COLUMN rerank_scores TEXT");
        if (!existing.has("rerank_strategy")) db.run("ALTER TABLE injection_metrics ADD COLUMN rerank_strategy TEXT");
        if (!existing.has("rerank_duration_ms")) db.run("ALTER TABLE injection_metrics ADD COLUMN rerank_duration_ms REAL");
        if (!existing.has("injected_node_types")) db.run("ALTER TABLE injection_metrics ADD COLUMN injected_node_types TEXT");
        if (!existing.has("active_type_boosts")) db.run("ALTER TABLE injection_metrics ADD COLUMN active_type_boosts TEXT");
      } catch { /* table may not exist yet */ }
    },
  },
  {
    version: 25,
    name: "add-compression-stats",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS compression_stats (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT,
          timestamp INT NOT NULL,
          command TEXT NOT NULL,
          strategy TEXT,
          original_chars INT NOT NULL,
          compressed_chars INT NOT NULL,
          savings_ratio REAL NOT NULL,
          duration_ms REAL
        )
      `);
      db.run(`CREATE INDEX IF NOT EXISTS idx_compress_ts ON compression_stats(timestamp)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_compress_cmd ON compression_stats(command)`);
    },
  },
  {
    version: 26,
    name: "add-compression-lines",
    up: (db) => {
      const tableInfo = db.query("PRAGMA table_info(compression_stats)").all() as { name: string }[];
      const existing = new Set(tableInfo.map(c => c.name));
      if (!existing.has("original_lines")) db.run("ALTER TABLE compression_stats ADD COLUMN original_lines INT");
      if (!existing.has("compressed_lines")) db.run("ALTER TABLE compression_stats ADD COLUMN compressed_lines INT");
      if (!existing.has("cmd_preview")) db.run("ALTER TABLE compression_stats ADD COLUMN cmd_preview TEXT");
    },
  },
  {
    version: 27,
    name: "add-compression-previews",
    up: (db) => {
      const tableInfo = db.query("PRAGMA table_info(compression_stats)").all() as { name: string }[];
      const existing = new Set(tableInfo.map(c => c.name));
      if (!existing.has("original_preview")) db.run("ALTER TABLE compression_stats ADD COLUMN original_preview TEXT");
      if (!existing.has("compressed_preview")) db.run("ALTER TABLE compression_stats ADD COLUMN compressed_preview TEXT");
    },
  },
  {
    version: 28,
    name: "add-token-tracking",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS token_tracking (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          timestamp INT NOT NULL,
          input_tokens INT DEFAULT 0,
          output_tokens INT DEFAULT 0,
          reasoning_tokens INT DEFAULT 0,
          cache_read_tokens INT DEFAULT 0,
          cache_write_tokens INT DEFAULT 0,
          cost REAL DEFAULT 0,
          turn_index INT DEFAULT 0,
          agent TEXT,
          model TEXT
        )
      `);
      db.run("CREATE INDEX IF NOT EXISTS idx_token_session ON token_tracking(session_id)");
      db.run("CREATE INDEX IF NOT EXISTS idx_token_ts ON token_tracking(timestamp)");
    },
  },
  {
    version: 29,
    name: "add-supertype-column",
    up: (db) => {
      try {
        const tableInfo = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
        const existing = new Set(tableInfo.map(c => c.name));
        if (!existing.has("supertype")) {
          db.run("ALTER TABLE memory_nodes ADD COLUMN supertype TEXT");
          db.run("CREATE INDEX IF NOT EXISTS idx_nodes_supertype ON memory_nodes(supertype)");
        }
        // Backfill supertype for existing nodes where type is known
        const untyped = db.query("SELECT id, type FROM memory_nodes WHERE supertype IS NULL AND type IS NOT NULL").all() as { id: string; type: string }[];
        for (const row of untyped) {
          const supertype = SUPERTYPE_BACKFILL[row.type] ?? null;
          if (supertype) {
            db.run("UPDATE memory_nodes SET supertype = ? WHERE id = ?", [supertype, row.id]);
          }
        }
      } catch { /* table may not exist yet */ }
    },
  },
  {
    version: 31,
    name: "add-agent-conversation-turns",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS agent_conversation_turns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          timestamp INT NOT NULL,
          turn_index INT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL DEFAULT '',
          tool_name TEXT,
          tool_args TEXT,
          tool_result TEXT,
          token_count INT DEFAULT 0,
          project_name TEXT,
          metadata TEXT
        )
      `);
      db.run("CREATE INDEX IF NOT EXISTS idx_conv_session ON agent_conversation_turns(session_id)");
      db.run("CREATE INDEX IF NOT EXISTS idx_conv_ts ON agent_conversation_turns(timestamp)");
      db.run("CREATE INDEX IF NOT EXISTS idx_conv_role ON agent_conversation_turns(role)");
    },
  },
  {
    version: 30,
    name: "add-tags-source-verification",
    up: (db) => {
      try {
        const tableInfo = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
        const existing = new Set(tableInfo.map(c => c.name));
        if (!existing.has("tags")) {
          db.run("ALTER TABLE memory_nodes ADD COLUMN tags TEXT");
        }
        if (!existing.has("source")) {
          db.run("ALTER TABLE memory_nodes ADD COLUMN source TEXT");
        }
        if (!existing.has("verification_count")) {
          db.run("ALTER TABLE memory_nodes ADD COLUMN verification_count INTEGER DEFAULT 0");
        }
      } catch { /* table may not exist yet */ }
    },
  },
  {
    version: 31,
    name: "add-domain-column",
    up: (db) => {
      try {
        const tableInfo = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
        const existing = new Set(tableInfo.map(c => c.name));
        if (!existing.has("domain")) {
          db.run("ALTER TABLE memory_nodes ADD COLUMN domain TEXT");
        }
      } catch { /* table may not exist yet */ }
    },
  },
  {
    version: 32,
    name: "add-injected-content",
    up: (db) => {
      try {
        const tableInfo = db.query("PRAGMA table_info(injection_metrics)").all() as { name: string }[];
        const existing = new Set(tableInfo.map(c => c.name));
        if (!existing.has("injected_content")) {
          db.run("ALTER TABLE injection_metrics ADD COLUMN injected_content TEXT");
        }
      } catch { /* table may not exist yet */ }
    },
  },
  {
    version: 33,
    name: "add-embedding-segments",
    up: (db) => {
      try {
        const tableInfo = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
        const existing = new Set(tableInfo.map(c => c.name));
        if (!existing.has("embedding_segments")) {
          db.run("ALTER TABLE memory_nodes ADD COLUMN embedding_segments TEXT");
        }
      } catch { /* table may not exist yet */ }
    },
  },
  {
    version: 34,
    name: "add-context-pressure",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS context_pressure (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          timestamp INT NOT NULL,
          pressure_pct INT NOT NULL,
          total_tokens INT NOT NULL DEFAULT 0,
          archived_count INT NOT NULL DEFAULT 0
        )
      `);
      db.run("CREATE INDEX IF NOT EXISTS idx_pressure_session ON context_pressure(session_id)");
      db.run("CREATE INDEX IF NOT EXISTS idx_pressure_ts ON context_pressure(timestamp)");
    },
  },
  {
    version: 35,
    name: "add-provenance-supersession",
    up: (db) => {
      const addCol = (col: string, def: string): void => {
        try {
          const info = db.query("PRAGMA table_info(memory_nodes)").all() as { name: string }[];
          const exists = new Set(info.map(c => c.name)).has(col);
          if (!exists) db.run(`ALTER TABLE memory_nodes ADD COLUMN ${col} ${def}`);
        } catch { /* ignore */ }
      };
      addCol("derived_from", "TEXT");
      addCol("derivation", "TEXT");
      addCol("status", "TEXT DEFAULT 'active'");
      addCol("valid_from", "INTEGER");
      addCol("valid_until", "INTEGER");
      addCol("supersedes_id", "TEXT");
      addCol("content_hash", "TEXT");
      try { db.run("CREATE INDEX IF NOT EXISTS idx_nodes_status ON memory_nodes(status)"); } catch { /* ignore */ }
      try { db.run("CREATE INDEX IF NOT EXISTS idx_nodes_supersedes ON memory_nodes(supersedes_id)"); } catch { /* ignore */ }
      try { db.run("CREATE INDEX IF NOT EXISTS idx_nodes_content_hash ON memory_nodes(content_hash)"); } catch { /* ignore */ }
      try { db.run("CREATE INDEX IF NOT EXISTS idx_nodes_valid_until ON memory_nodes(valid_until)"); } catch { /* ignore */ }
    },
  },
  {
    version: 36,
    name: "add-index-state",
    up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS index_state (
          scope TEXT NOT NULL,
          index_type TEXT NOT NULL,
          revision INT NOT NULL DEFAULT 0,
          node_count INT NOT NULL DEFAULT 0,
          hash TEXT,
          updated_at INT NOT NULL,
          PRIMARY KEY (scope, index_type)
        )
      `);
      try { db.run("CREATE INDEX IF NOT EXISTS idx_index_state_type ON index_state(index_type)"); } catch { /* ignore */ }
    },
  },
  {
    version: 37,
    name: "add-subtask-column",
    up: (db) => {
      // Subtask-aligned retrieval (Shen 2602.21611): phase tag on memory nodes —
      // "analysis" | "localization" | "editing" | "validation" | null
      const hasSubtask = db
        .query("SELECT COUNT(*) AS n FROM pragma_table_info('memory_nodes') WHERE name = 'subtask'")
        .get() as { n: number };
      if (!hasSubtask.n) db.run("ALTER TABLE memory_nodes ADD COLUMN subtask TEXT");
      try { db.run("CREATE INDEX IF NOT EXISTS idx_nodes_subtask ON memory_nodes(subtask)"); } catch { /* ignore */ }
    },
  },
  {
    version: 38,
    name: "add-keywords-column",
    up: (db) => {
      // Separate keywords field for mandatory short summary + BM25 (hub network vectors)
      // Keywords are short comma tokens, BM25-indexed ×2 weight for lexical match + summary 1×
      const hasKeywords = db
        .query("SELECT COUNT(*) AS n FROM pragma_table_info('memory_nodes') WHERE name = 'keywords'")
        .get() as { n: number };
      if (!hasKeywords.n) db.run("ALTER TABLE memory_nodes ADD COLUMN keywords TEXT");
      try { db.run("CREATE INDEX IF NOT EXISTS idx_nodes_keywords ON memory_nodes(keywords)"); } catch { /* ignore */ }
      // Backfill existing nodes' summary/keywords BM25 is lazy — next write reindexes; no bulk rebuild needed now
    },
  },
  {
    version: 39,
    name: "add-intent-lines",
    up: (db) => {
      // Agent-declared per-round intent lines (own words, ≤30 tokens): caught by
      // text.complete hook, logged here for statistics (no consumer yet).
      db.run(`
        CREATE TABLE IF NOT EXISTS intent_lines (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          turn INT NOT NULL DEFAULT 0,
          timestamp INT NOT NULL,
          user_msg_hash TEXT,
          raw_text TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'agent'
        )
      `);
      try { db.run("CREATE INDEX IF NOT EXISTS idx_intent_session ON intent_lines(session_id)"); } catch { /* ignore */ }
      try { db.run("CREATE INDEX IF NOT EXISTS idx_intent_ts ON intent_lines(timestamp)"); } catch { /* ignore */ }
    },
  },
  {
    version: 40,
    name: "add-intent-message-part-ids",
    up: (db) => {
      // Join intent lines to exact messages/parts: text.complete input carries
      // {sessionID, messageID, partID} (verified via binary strings) — persist
      // them instead of relying solely on the shared session box.
      const cols = db.query("SELECT name FROM pragma_table_info('intent_lines')").all() as Array<{ name: string }>;
      const names = new Set(cols.map((c) => c.name));
      if (!names.has("message_id")) db.run("ALTER TABLE intent_lines ADD COLUMN message_id TEXT");
      if (!names.has("part_id")) db.run("ALTER TABLE intent_lines ADD COLUMN part_id TEXT");
      try { db.run("CREATE INDEX IF NOT EXISTS idx_intent_message ON intent_lines(message_id)"); } catch { /* ignore */ }
    },
  },
  {
    version: 41,
    name: "add-stage-timings",
    up: (db) => {
      // Per-stage latency JSON ({"search":12.4,"rerank":88.1,...}) — the
      // "measure before optimizing" prerequisite for the RAG efficiency
      // review (injection path is latency-sensitive: blocks first token).
      try {
        const tableInfo = db.query("PRAGMA table_info(injection_metrics)").all() as { name: string }[];
        const existing = new Set(tableInfo.map(c => c.name));
        if (!existing.has("stage_timings")) db.run("ALTER TABLE injection_metrics ADD COLUMN stage_timings TEXT");
      } catch { /* table may not exist yet */ }
    },
  },
  {
    version: 42,
    name: "add-node-edges",
    up: (db) => {
      // n:m node relationships (plan: task:n-m-node-links-implementation-2026-12-29,
      // skill:sqlite-migration-safety). Replaces parent_ids JSON as the source of
      // truth for graph queries; parent_ids stays as the read cache (Phase 6.3
      // switches readers later). rowid style = repo convention (temporal_edges).
      // EVERY statement is idempotent — runMigrations re-runs all migrations.
      db.run(`
        CREATE TABLE IF NOT EXISTS node_edges (
          from_id TEXT NOT NULL,   -- child
          to_id   TEXT NOT NULL,   -- parent when kind='parent'
          kind    TEXT NOT NULL DEFAULT 'parent',  -- parent|relates|supersedes|derives|references
          weight  REAL NOT NULL DEFAULT 1.0,
          metadata TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
          PRIMARY KEY (from_id, to_id, kind),
          CHECK (from_id <> to_id)
        )
      `);
      db.run("CREATE INDEX IF NOT EXISTS idx_edges_to ON node_edges(to_id, from_id, kind)");
      db.run("CREATE INDEX IF NOT EXISTS idx_edges_kind ON node_edges(kind)");

      // Backfill from the parent_ids cache — idempotent (INSERT OR IGNORE dedupes
      // via PK). json_valid guard FIRST: json_each THROWS on malformed JSON and
      // would abort the whole migration. Entries resolve as id OR label
      // (sqlite.ts resolveNodeKey). Dangling/self refs are skipped by the WHERE.
      db.run(`
        INSERT OR IGNORE INTO node_edges (from_id, to_id, kind)
        SELECT n.id, COALESCE(t.id, l.id), 'parent'
        FROM (SELECT id, parent_ids FROM memory_nodes
              WHERE parent_ids IS NOT NULL AND json_valid(parent_ids)) n,
             json_each(n.parent_ids) p
        LEFT JOIN memory_nodes t ON t.id = p.value
        LEFT JOIN memory_nodes l ON l.label = p.value
        WHERE COALESCE(t.id, l.id) IS NOT NULL AND COALESCE(t.id, l.id) <> n.id
      `);
    },
  },
  {
    version: 43,
    name: "backfill-references-edges",
    up: (db) => {
      // memory_links → kind='references' backfill (plan: task:nm-readers-followup-2026-12-30,
      // skill:sqlite-migration-safety). memory_links is NOT dropped — dual-write
      // continues until a verified follow-up drop (v44) after live drift audits
      // stay 0. runMigrations re-runs ALL migrations every open → idempotent:
      // INSERT OR IGNORE dedupes via the (from_id, to_id, kind) PK (the v42
      // backfill precedent; self-edges are excluded by WHERE so the CHECK cannot
      // fire). Resolved links only: target_id IS NULL = pending label (no edge
      // possible until the label exists — R1's resolver writes it then); EXISTS
      // guards skip dangling endpoints so the post-migration audit stays clean.
      db.run(`
        INSERT OR IGNORE INTO node_edges (from_id, to_id, kind)
        SELECT l.source_id, l.target_id, 'references'
        FROM memory_links l
        WHERE l.target_id IS NOT NULL
          AND l.source_id <> l.target_id
          AND EXISTS (SELECT 1 FROM memory_nodes n WHERE n.id = l.source_id)
          AND EXISTS (SELECT 1 FROM memory_nodes n WHERE n.id = l.target_id)
      `);
    },
  },
  {
    version: 44,
    name: "backfill-node-source-provenance",
    up: (db) => {
      // plan:enforce-node-creation-invariants L3: historical rows written
      // before the invariant was enforced (source landed NULL via
      // `node.source ?? null`) get CLASSIFIED provenance, not a blanket label:
      //   - consolidation artifacts (metadata.source='consolidation') -> auto_extract
      //     (automatic extraction path — matches consolidation.ts's own stamp)
      //   - learn-reflect children (labels ending ':analysis'/':fix') -> reflection
      //   - everything else (memory-set writes + seeds) -> manual
      // Idempotent by construction: only rows STILL NULL/empty are touched, and
      // L2 (queryCreateNode throw) prevents new offenders — re-running is a no-op.
      db.run(`
        UPDATE memory_nodes SET source = 'auto_extract'
        WHERE (source IS NULL OR TRIM(source) = '')
          AND json_valid(metadata)
          AND json_extract(metadata, '$.source') = 'consolidation'
      `);
      db.run(`
        UPDATE memory_nodes SET source = 'reflection'
        WHERE (source IS NULL OR TRIM(source) = '')
          AND (label LIKE '%:analysis' OR label LIKE '%:fix')
      `);
      db.run(`
        UPDATE memory_nodes SET source = 'manual'
        WHERE source IS NULL OR TRIM(source) = ''
      `);
    },
  },
];
