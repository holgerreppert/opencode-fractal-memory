/**
 * TOOL INSTRUCTIONS — SINGLE SOURCE OF TRUTH.
 *
 * Every instruction string this plugin puts in front of the model lives here:
 * the top-level `description` of each registered tool plus the `.describe()`
 * text of each of its arguments. Tool modules IMPORT from this file — never
 * inline instruction text in a tool definition again.
 *
 * Registered tools (see createToolMap in src/plugin/tools.ts):
 *   archivecontext, expand, memory, memory_search/fetch/get/set,
 *   project_hub, context, learn, journal, graph, refactor, skeletonize,
 *   memory_session_messages
 * plus the two MCP-server tools that carry their own text (mcp_memory,
 * mcp_graph). The MCP `expand` tool reuses `expand` here directly.
 *
 * NOT included: describes on internal handler factories (core.ts, journal.ts,
 * search.ts, stats.ts, …). Those handlers are dispatched by the consolidated
 * tools above — their `description`/`describe` fields are never registered, so
 * their text never reaches the model; it is developer documentation only.
 *
 * Editing rules:
 *   - One commented section per tool; keep the comment honest about WHEN the
 *     tool should be used (that half of the text is what prevents misuse).
 *   - Arg describes must state constraints (required-ness, scales, "do NOT
 *     prepend project:/global:") — vague describes caused real failures.
 *   - Descriptions may reference dynamic values only as examples; anything
 *     computed at runtime belongs in the tool's execute(), not here.
 */

/** Shape of one tool's instruction payload. */
export interface ToolInstruction {
  /** Top-level tool description shown in the model's tool list. */
  description: string;
  /** Arg name → `.describe()` text. Args without an entry ship bare. */
  args: Record<string, string>;
}

export const TOOL_INSTRUCTIONS = {
  // =========================================================================
  // archivecontext — prune/compact the live conversation.
  // The #1 misuse historically: topic-only calls that select nothing. The
  // description MUST keep saying that topic alone is not a selector, that
  // delete=true is irreversible, and that allFlagged:true is WHOLE-SESSION
  // only — it sweeps the current task's messages too, so it is never a
  // default (user policy 2026-12-25: targeted messageIds/range mid-task).
  // =========================================================================
  archivecontext: {
    description: `Compress (prune) conversation messages to free context. Two modes — choose carefully:

## ARCHIVE (default, delete=false or omitted)
Content is SAVED as a contexthistory memory node and removed from the conversation.
Recoverable later with memory(mode="fetch", label="LABEL") — but only within the retention window: archives are kept for historyTtlDays (default 7 days) and are then AUTO-PURGED along with their registry entries. The connection to archived content also dies at compaction, so treat archive as "offload now, likely gone later", not permanent storage.
Use for content that is irrelevant NOW but MIGHT be valuable in the near term:
- Large analyses, completed debugging sessions, research results
- Decisions that might be revisited, code reviews, exploration notes
Rule of thumb: "Could I need this in the next few sessions?" → archive. Anything that must survive longer belongs in a memory node (memory mode="set") instead.

## DELETE (delete=true)
Content is PERMANENTLY REMOVED with NO backup. It cannot be recovered.
Use ONLY for content that is pure noise — things no one will ever need again:
- Empty tool outputs, redundant file listings (ls, find, glob results)
- Duplicate error messages, debugging breadcrumbs that served their purpose
- Truncated/corrupt content, irrelevant digressions, stale context
Rule of thumb: "Is this pure noise?" → delete. When in doubt, ARCHIVE.

DO NOT use delete for: analyses, decisions, code context, file contents, conversation turns, or anything with potential future value.

## allFlagged:true — WHOLE-SESSION only, never a default
allFlagged sweeps EVERY digest-flagged message in the whole session (max 10, >=500 tokens) — including messages from the CURRENT task. Use it ONLY when you intend to archive ALL context of this conversation; established context and work for the running task would be gone from the live conversation (recoverable later via memory(mode="fetch"), but the task itself loses its footing). For task-scoped pruning always prefer targeted messageId/messageIds or range. When unsure, do NOT reach for allFlagged.

Args:
  topic: short label for this compression batch, e.g. debugging-graph-hook (optional — derived if omitted)
  IMPORTANT: topic alone selects nothing — you must ALSO pass one of: messageId/messageIds, content, range, fromTime/toTime/pattern, or allFlagged:true. If unsure which messages to pick, pick targeted ids or a range instead — allFlagged is NOT a default (it archives the largest flagged messages whole-session; see the allFlagged warning below).
  messageId/messageIds: archive specific messages by their raw ids (the ids shown in the nudge/markers). Already-archived ids are skipped, not an error.
  content: JSON-encoded array of messages to compress, each with these fields:
    messageId: the raw message id (the marker shown on the message)
    topic: per-message sub-topic
    description: SMALL (1-3 lines) description of the message content — shown in the compressed placeholder and stored as the archive summary
  range: inclusive msgId range, e.g. "msg_abc:msg_def" or "msg_abc-msg_def" — archives every message between the two ids in view order (inclusive), inclusive bounds. Combine with fromTime/toTime/pattern to narrow.
  fromTime/toTime: ISO timestamp bounds (inclusive)
  pattern: substring filter (applied after range/time)
  delete: boolean — when true, messages are PERMANENTLY DELETED (no backup, no node created). When false (default), messages are ARCHIVED (saved to a memory node, recoverable later).
  pause/resume: boolean — pause silences the digest's HIGH/MEDIUM archive flag lines for this session (the context-pressure dashboard stays); resume re-enables them and resets the nudge budget. Pass one, not both.

Note on message ids: ids from compacted/older messages may no longer exist ("unknown") — the digest stops flagging such ids automatically; prefer range or hand-picked ids from RECENT markers over ids from old nudge markers, and avoid allFlagged for task-scoped pruning (it sweeps the current task too).

The plugin either replaces archived messages with a compact placeholder linking to the saved node, or permanently removes deleted messages.`,
    args: {
      topic:
        "Short label for this compression batch. Optional — derived from content/range if omitted. Alone it selects nothing: also pass content, range/pattern/fromTime/toTime, or allFlagged:true",
      content: "JSON-encoded array of messages to compress, each with messageId, topic, description",
      messageId:
        'Archive a single message by id (shorthand — same ids the nudge/markers show, e.g. "msg_abc123"). Already-archived ids are skipped, not an error.',
      messageIds: "Archive several messages by id in one call. Already-archived ids are skipped, not an error.",
      allFlagged:
        "Archive every digest-flagged message (>= 500 tokens — the SAME threshold the digest flags at, max 10) in one call. Auto-generates topic/description from content. Overrides content. WHOLE-SESSION ONLY: spans every flagged message including the CURRENT task's — use ONLY when you intend to archive all context (established task context/work would be gone from the live conversation); otherwise prefer targeted messageIds/range. NOTE: allFlagged always ARCHIVES (never deletes) — bulk safety.",
      pause:
        "Pause the digest's HIGH/MEDIUM archive flag lines for this session (the context-pressure dashboard line stays). Use when the user says stop archiving. One-shot toggle — pass only pause.",
      resume:
        "Resume digest archive flag lines after pause — also resets the consecutive-nudge budget. One-shot toggle — pass only resume.",
      range:
        'Inclusive msgId range, e.g. "msg_abc:msg_def" or "msg_abc-msg_def" — archives every message between the two ids in view order (inclusive). Auto-generates description from content. Use to archive a contiguous block without listing each id.',
      fromTime: "ISO timestamp lower bound (inclusive) — only messages at/after this time are considered.",
      toTime: "ISO timestamp upper bound (inclusive) — only messages at/before this time are considered.",
      pattern: "Substring filter — only messages whose text contain this string are archived (combines with range/time).",
      delete:
        "PERMANENTLY DELETE messages with NO backup. Content is gone forever. Use ONLY for pure noise (empty tool outputs, redundant listings, duplicate errors). When false (default), content is ARCHIVED to a memory node and recoverable. DO NOT delete analyses, decisions, code context, or anything with potential future value.",
    },
  },

  // =========================================================================
  // expand — retrieve a stashed (offloaded) tool output. Fail-open by design:
  // a missing ref must return a helpful error, never throw.
  // =========================================================================
  expand: {
    description:
      "Retrieve a stashed tool output by ref (path from [Original stashed — cat <path>] banner). Supports slice/filter without re-injecting the full dump. Fails open — returns error if ref not found.",
    args: {
      ref: "Stash path, e.g. /home/.../.config/opencode/scratch/<hash>.out or just <hash>",
      maxTokens: "Max tokens to return (~4 chars/token). Default 2000.",
      filter: "If 'error', return only error lines ±3 context, collapsed repeats.",
      slice: "Slice: head 50 lines, tail 50, or full (capped by maxTokens).",
    },
  },

  // =========================================================================
  // skill — discover, load, create, and update skill nodes (type=skill).
  // Skills are reusable instructions for specific tasks stored as memory
  // nodes. Use list to discover, load to inject full content, create to
  // add new skills, update to modify existing ones.
  // =========================================================================
  skill: {
    description: `SKILL TOOL — discover, load, create, and update skill nodes (type=skill). Skills are reusable instructions for specific tasks.

WHEN to use:
  - Before starting a task that might have a skill → skill(mode="list") to see what's available
  - When a skill is relevant to current work → skill(mode="load", label="...") to inject its full content
  - After learning a reusable pattern → skill(mode="create") to save it as a skill
  - When a skill needs updating → skill(mode="update") to modify it

MODES:
  list — Show all available skills (label + summary + importance). Optional query to filter. Ex: skill(mode="list") or skill(mode="list", query="svelte")
  load — Inject a skill's full content into conversation. Bumps access count. Ex: skill(mode="load", label="skill:svelte-code-writer")
  create — Create a new skill node. Requires label + content. Ex: skill(mode="create", label="skill:my-pattern", content="# My Pattern\n...")
  update — Update an existing skill node's content, summary, or keywords. Ex: skill(mode="update", label="skill:my-pattern", content="Updated content")

WORKFLOW:
  1. skill(mode="list") to discover available skills
  2. skill(mode="load", label="...") when a skill is relevant
  3. Follow the skill's instructions
  4. skill(mode="create") to save new reusable patterns`,
    args: {
      mode: "Mode: list (show skills), load (inject content), create (new skill), update (modify existing)",
      label: "Skill label, e.g. skill:svelte-code-writer (required for load/create/update)",
      content: "Full skill content in markdown (required for create, optional for update)",
      summary: "Short 1-2 line summary (150-220 chars) — BM25-indexed",
      keywords: "Comma-separated keywords (5-10 tokens) — BM25-indexed ×2 weight",
      query: "Optional filter for list mode — matches against label, summary, content",
    },
  },

  // =========================================================================
  // memory — the unified 9-mode memory tool (the workhorse; 997+ calls).
  // Workflow the description must always teach: search → drilldown/get →
  // set/verify. Search FIRST with concise keywords, never the raw user text.
  // =========================================================================
  memory: {
    description: `PERSISTENT MEMORY — search existing knowledge first (100× cheaper than reading codebase cold). Unified tool with 9 modes + 4 verb aliases (memory_search, memory_fetch, memory_get, memory_set).

WHEN vs WHAT — decision per your task:
  Have a question or need context BEFORE reading/editing? → search (ALWAYS FIRST). Use concise keywords, NOT the raw user message. Example: query="auth JWT verification" not "what did we do about JWT?".
  Have a UUID from search/list? → get (id="6fb185e2-..."). Have an exact label like "fact:opencode-fractal-memory-hub" or "rule:mandatory:memory"? → fetch (label="..."). get accepts id OR label; fetch/drilldown use label; replace needs newText+oldText after get.
  Want to save what you just learned? → set (label + content + type) AFTER significant tool result — WHY it helps (prevents re-discovery). Verify with learn(mode=verify) after.
  Want to see what's stored? → list (survey by scope/level/importance).
  Need full graph with sources? → drilldown (after search) or drilldown_query (keyword top-down).

MODES — what + how + when + example:
  search — Find memories by keyword. Use BEFORE any edit/bash/write. Params: query (required, concise), limit (default 5), tagsFilter (intersection), rerank, rerank_mode "keyword"|"cross-encoder", task_intent. Ex: memory(mode="search", query="auth flow", limit=5) or memory_search(query="auth flow"). Also via alias: memory_search(query="auth flow"). Workflow: search → if >50% match then drilldown/get → set/verify.
  get — Get one node by UUID id (preferred) OR exact label. Scope defaults to project. Ex: memory(mode="get", id="6fb185e2-...") or memory_get(id="..."). Alias: memory_get.
  fetch — Quick lookup by exact label (sticky, dot:, rule:, fact:). Scope defaults to project. Ex: memory(mode="fetch", label="fact:svelte-stack") or memory_fetch(label="fact:svelte-stack"). For contexthistory chains (archived conversation) add slice="m0413" to get ONE archived message instead of the whole mega-node.
  drilldown — Full context with fractal source chain for a node found via search. Param: label (exact) or id. Use AFTER search when relevance >50%. Ex: memory(mode="drilldown", label="fact:opencode-fractal-memory-hub").
  drilldown_query — Top-down drilldown by keyword (no id needed). Ex: memory(mode="drilldown_query", query="ranking").
  set — Store new node. Required: label, content, type (semantic: fact/lesson/concept/decision/knowledge/how_to...; episodic: event/note/session...). **Mandatory: summary (1-2 lines) + keywords (5-10 comma tokens, BM25 ×2 for hub network) — auto-generated if omitted.** Optional: level, importance, sticky, usefulness_score, tags via metadata. Ex: memory(mode="set", label="fact:auth-decision", content="We chose JWT via ...", type="fact", summary="JWT via jose, RS256", keywords="auth,jwt,jose,RS256") or memory_set(label="...", content="...", type="fact", summary="...", keywords="...").
  replace — Fix outdated node. Must re-read with get/fetch first to get current text. Params: id OR label + oldText + newText. Ex: memory(mode="replace", label="fact:x", oldText="old", newText="new").
  delete — Remove node by id or label. Verify via memory(mode="delete", label="..."); check existence before delete.
  list — Survey nodes: scope global|project|all, level, type_filter, limit. Ex: memory(mode="list", scope="project", limit=10).

ALIASES — distinct tools for discoverability (same handlers, clearer intent):
  memory_search(query, limit, tagsFilter) — alias for mode="search"
  memory_fetch(label) — alias for mode="fetch"
  memory_get(id|label) — alias for mode="get"
  memory_set(label, content, type, ...) — alias for mode="set"

WORKFLOW (always):
  search → drilldown/get → set/verify/replace
  NEVER drilldown with vague query — search first with concise keywords.
  BEFORE memory(mode="replace") re-read with get/fetch to ensure current content.
  AFTER set, run learn(mode="verify", label="...") to certify (diminishing returns 0.2/(1+verificationCount)).

TIPS:
  - memory(mode="search") BEFORE any edit/bash/write saves retracing past work (100×).
  - For context pressure >60%: context(mode="check") → compress; for facts/conventions keep semantic type (365d) not episodic (7d).
  - See also: graph(relation="search", query="Symbol") for code, context tool for compression, learn tool for verification.`,
    args: {
      mode: "Which memory operation to perform",
      scope: "global = cross-project rules, project = current repo (default), all = both",
      id: "Node UUID (preferred) — from search/list results. get accepts id OR label.",
      label:
        "Unique label, e.g. fact:auth-decision — bare label only, never prefix project:/global:",
      slice:
        'fetch only: slice extraction for multi-slice nodes (contexthistory) — a message ref like "m0413" or 1-based position ("3"); returns just that slice',
      query: "Concise keywords (NOT the raw user message) — e.g. 'auth JWT verification'",
      content: "Full node content (markdown) — what + why it helps future-you",
      summary: "Short 1-2 line summary (150-220 chars) — BM25-indexed; auto-generated if omitted",
      keywords:
        "Comma-separated keywords 5-10 tokens — BM25 ×2 weight for hub network lexical search; auto-generated if omitted",
      level: "Compression level 0 (raw) … 5 (most compressed)",
      parent_ids: "Comma-separated parent labels/ids for positioning in the hub network",
      importance: "Importance on a 0-2 scale (default 0.5) — NOT 0-100; out-of-range values are clamped",
      type:
        "Node type. semantic (365d): fact/lesson/concept/decision/knowledge/architecture/how_to/preference/rule; episodic (7d): event/note/session/task/plan. 'dot' = Graphviz DOT source (label must start 'dot:').",
      ttl_days: "Days until auto-expiry (0 = never)",
      no_embedding: "true → skip embedding generation (keyword/BM25 search only)",
      sticky: "true → survives compression (use for dot:/rule:)",
      usefulness_score: "Usefulness score 0-5 (learn(mode=rate) adjusts it)",
      metadata: "JSON string of metadata (e.g. tags) for filtered search",
      limit: "Max results (default 5 for search)",
      min_level: "Minimum compression level filter (0=raw)",
      max_level: "Maximum compression level filter",
      min_usefulness: "Minimum usefulness score filter (0-5)",
      temporal_hops: "Multi-hop temporal expansion depth (0=off, 1-5 for depth)",
      rerank: "Re-rank results (default true)",
      rerank_mode: "Rerank strategy: keyword (default) or cross-encoder (local ONNX model, better relevance)",
      tagsFilter: "Intersection filter — only nodes containing ALL tags (search)",
      subtask: "Coding phase of this query: analysis/localization/editing/validation — boosts memories captured in the same phase",
      task_intent: "8-way task intent of this query (debug/implement/understand/plan/verify/research/decide/reflect) — boosts matching nodes (requires ranking.featureWeights.intent > 0)",
      domain_filter: "Filter to specific memory domain (architecture/operations/knowledge/rules/history/patterns/preferences)",
      expand_links: "Expand results with wiki-linked nodes (default true)",
      expand_temporal: "Expand results with temporally adjacent nodes (conversation flow)",
      category_filter: "Filter to specific memory category (episodic=fast decay, semantic=long-term)",
      type_filter: "Filter by node type in search/list (e.g. storedcontext, workflow, lesson, fact)",
      project_name: "Filter to a specific project (default: the current project)",
      max_depth: "Maximum drilldown depth (default 10)",
      max_results: "Maximum results to return (default 20)",
      oldText: "EXACT current text to replace — copy verbatim from a fresh memory(mode=get), do not reconstruct from memory",
      newText: "Replacement text",
    },
  },

  // =========================================================================
  // memory_search — verb alias for memory(mode="search").
  // The single most important instruction: SEARCH FIRST, concise keywords.
  // =========================================================================
  memory_search: {
    description:
      'memory_search — alias for memory(mode="search"). USE WHEN you need prior context BEFORE reading/editing. ALWAYS FIRST — 100× cheaper than read. Use concise keywords (not raw user message). Workflow: search → if >50% match drilldown/get → set. Params: query (required), limit, tagsFilter intersection, rerank, rerank_mode, scope, task_intent, min_usefulness. Ex: memory_search(query="auth JWT verification", limit=5)',
    args: {
      query: "Concise keywords (NOT raw user message) — e.g. 'auth JWT verification'",
      limit: "Max results (default 5)",
      tagsFilter: "Intersection filter — only nodes containing ALL tags",
      rerank: "Re-rank results (default true)",
      rerank_mode: "cross-encoder = local ONNX better relevance",
      scope: "global= cross-project rules, project=current repo (default), all=both",
      category_filter: "Filter to specific memory category (episodic/semantic)",
      min_level: "Minimum compression level filter (0=raw)",
      max_level: "Maximum compression level filter",
      min_usefulness: "Minimum usefulness score filter (0-5)",
      project_name: "Filter to a specific project (default: current project)",
      subtask: "Coding phase of this query: analysis/localization/editing/validation",
      task_intent: "8-way task intent (debug/implement/understand/plan/verify/research/decide/reflect) — boosts matching nodes",
      domain_filter: "Filter to memory domain (architecture/operations/knowledge/rules/history/patterns/preferences)",
      type: "Filter by node type (storedcontext/workflow)",
      type_filter: "Filter by node type — any type string (takes precedence over type)",
      temporal_hops: "Multi-hop temporal expansion depth (0=off, 1-5 for depth)",
      expand_links: "Expand results with wiki-linked nodes (default true)",
      expand_temporal: "Expand results with temporally adjacent nodes (conversation flow)",
    },
  },

  // =========================================================================
  // memory_fetch — verb alias for memory(mode="fetch"): exact-label lookup.
  // =========================================================================
  memory_fetch: {
    description:
      'memory_fetch — alias for memory(mode="fetch"). USE WHEN you know the exact label (fact:..., rule:..., dot:...). Quick lookup by exact label. Ex: memory_fetch(label="fact:svelte-stack") or with scope global. For contexthistory chains add slice="m0413" to fetch ONE archived message instead of the whole node.',
    args: {
      label: "Exact label — e.g. 'fact:opencode-fractal-memory-hub', 'rule:mandatory:memory', 'dot:arch'",
      scope: "global = cross-project, project = current repo (default), all = both",
      slice: 'Slice extraction for multi-slice nodes (contexthistory): message ref like "m0413" or 1-based position ("3") — returns only that slice',
    },
  },

  // =========================================================================
  // memory_get — verb alias for memory(mode="get"): one node by id or label.
  // =========================================================================
  memory_get: {
    description:
      'memory_get — alias for memory(mode="get"). USE WHEN you have UUID id from search/list OR exact label. Returns one node with content + metadata. Ex: memory_get(id="6fb185e2-...") or label="fact:x". Use after search when >50% match.',
    args: {
      id: "UUID from search/list results",
      label: "Exact label if you have it",
      scope: "global = cross-project, project = current repo (default), all = both",
    },
  },

  // =========================================================================
  // memory_set — verb alias for memory(mode="set"): store new knowledge.
  // Required trio is label + content + type; summary/keywords strongly
  // preferred (BM25 ×2 for the hub network).
  // =========================================================================
  memory_set: {
    description:
      'memory_set — alias for memory(mode="set"). USE WHEN you want to STORE new knowledge AFTER a significant tool result. Required: label, content, type. Choose type: semantic (fact/lesson/concept/decision/knowledge/architecture/how_to/preference/rule) 365d vs episodic (event/note/session/task/plan) 7d. Strongly preferred: summary + keywords (BM25 ×2). Position in the hub via parent_ids. Ex: memory_set(label="fact:auth-decision", content="We chose JWT via ...", type="fact"). Verify after with learn(mode=verify).',
    args: {
      scope: "global = cross-project rules, project = current repo (default), all = both",
      label: "Unique label — e.g. 'fact:my-decision', 'lesson:bug-2026-09-05'",
      content: "Full node content (markdown) — what + why it helps future-you",
      type: "Node type — semantic: fact/lesson/concept/decision/knowledge/architecture/how_to, episodic: event/note/session/task/plan",
      summary: "Short 1-2 line summary (150-220 chars) — BM25-indexed; auto-generated if omitted",
      keywords: "Comma-separated keywords 5-10 tokens — BM25 ×2 weight for hub network lexical search; auto-generated if omitted",
      level: "Compression level 0 (raw) … 5 (most compressed)",
      parent_ids: "Comma-separated parent labels/ids for positioning in the hub network",
      importance: "Importance on a 0-2 scale (default 0.5) — NOT 0-100; out-of-range values are clamped",
      ttl_days: "Days until auto-expiry (0 = never)",
      no_embedding: "true → skip embedding generation (keyword/BM25 search only)",
      sticky: "true → survives compression (use for dot:/rule:)",
      usefulness_score: "Usefulness score 0-5 (learn(mode=rate) adjusts it)",
      metadata: "JSON string of metadata (e.g. tags) for filtered search",
    },
  },

  // =========================================================================
  // project_hub — positioned network for project-structure knowledge.
  // POSITION IS THE CORE TASK: the description must keep teaching the
  // mandatory search → network → pick-parent → set ritual, because nodes
  // placed under the hub root alone are effectively unfindable.
  // =========================================================================
  project_hub: {
    description: `PROJECT HUB — crystallized tool for **crystal-clear project structure knowledge** as a **fine-grained positioned network**. Use it exactly as instructed — position is everything.

=== CRYSTALLIZED INSTRUCTIONS — FOLLOW EXACTLY ===

1. PURPOSE (crystal-clear, not fuzzy): Store ONLY project-structure knowledge:
   - Architecture decision + WHY (e.g. why SQLite vs Postgres, why Svelte 5 runes, why subprocess WASM)
   - Project structure discovery (what lives where, how layers connect: storage→application→plugin→management/Svelte)
   - Common mistakes & EXACT solution (error signature + fix file:line, verified)
   - Convention / preference / pattern that future code MUST follow
   → If it is not crystal-clear and positioned, it does NOT belong in hub (use memory event instead).

2. POSITION IS CENTRAL — FINDING THE RIGHT NODE IS THE CORE TASK:
   Hub is NOT a flat list. It is a **positioned network via parent_ids vectors**:
   - L0 \`fact:opencode-fractal-memory-hub\` = root router
   - L1 \`arch:*\`/\`convention:*\`/\`decision:*\` = structural map (e.g. arch:svelte-frontend, arch:storage-and-query-layers, convention:dev-install-and-cache)
   - L2 \`lesson:*\`/\`fix:*\`/\`knowledge:*\` = leaves situated under their L1 parent
   **Rule: New node belongs under its most specific parent, not hub root.**
   - Svelte brain-smoothing lesson → parent_ids="arch:svelte-frontend,fact:opencode-fractal-memory-hub" (WRONG if only hub)
   - BM25 keywords bug → parent_ids="arch:storage-and-query-layers,fact:..."
   Wrong position = not found, even with perfect keywords. Finding the right position is more important than the content itself.

3. MANDATORY 3-STEP BEFORE EVERY set:
   a) project_hub(mode="search", query="<your topic>")  — find related hub nodes
   b) project_hub(mode="network") — see current positioned map (hub + L1 + L2, capped 1.5KB)
   c) Pick the most specific parent from (a)+(b). If none exists, FIRST create it: project_hub(set, label="arch:new-area", parent_ids="fact:opencode-fractal-memory-hub", ...), THEN place your node under it.

4. WHEN vs memory — CHOOSE CORRECT TOOL:
   - Structural knowledge (decision, structure, mistake/solution, convention) → project_hub set
   - Episode/log/session trace → memory set type=event
   - Question about structure/decision/error → project_hub search FIRST (not memory_search)

5. EVERY hub node MUST be: crystal-clear (precise, verified file:line, no vague prose) + lean (1-2 line summary 150-220 chars, BM25 1×) + keywords (5-10 comma tokens, BM25×2, must include parent area terms) + correct parent_ids vector + file: tags. Sticky for hub/dot.

MODES:
  search — hub network only (parent_ids-boosted, summary+keywords lexical). Ex: project_hub(mode="search", query="svelte skeleton")
  get/fetch/drilldown — by label (arch:..., decision:..., lesson:...) or id. Ex: project_hub(mode="get", label="arch:svelte-frontend")
  set — create at correct position. Required: label (kebab, e.g. arch:..., decision:..., lesson:fix-...), content (crystal-clear what+why with file:line), type, summary, keywords, parent_ids (most specific parent, not just hub). Ex: project_hub(mode="set", label="fix:bm25-keywords", content="...", type="fix", summary="BM25 now indexes keywords ×2", keywords="bm25,keywords,search,hub", parent_ids="arch:storage-and-query-layers,fact:opencode-fractal-memory-hub")
  network — hub digest (hub + positioned children, capped 1.5KB) — use to find correct parent position before set. Injected as [memory-plugin:hub] when enabled, but explicit network gives full map.

TIPS: search → network → pick parent → set with correct parent_ids. If you skip step 3, the node will be buried and the tool will warn ⚠ only hub.
`,
    args: {
      mode: "Which hub operation",
      scope: "Scope, default project",
      query: "Search query for hub network (search mode)",
      label: "Label for get/fetch/set (e.g. decision:use-svelte, lesson:bug-2026-09-06)",
      id: "UUID for get",
      content: "Crystal-clear what+why for project structure (verified, file:line)",
      type: "Hub type: arch(=architecture)/fact/decision/lesson/fix/convention/knowledge/skill/playbook/dot/workflow — pick type that matches parent area",
      summary:
        "Crystal-clear 1-2 line summary 150-220 chars — BM25 1× (auto-generated if omitted but explicit + positioned is better)",
      keywords:
        "5-10 comma tokens for BM25 ×2 hub lexical search — must include parent area terms for positioning (auto-generated if omitted)",
      parent_ids:
        "CRITICAL — comma parent_ids to correct position in hub network (most specific parent, e.g. arch:svelte-frontend,fact:opencode-fractal-memory-hub) — auto-adds hub root if omitted but specific parent is mandatory for fine-grained placement",
      importance: "Importance on a 0-2 scale (default 0.5)",
      limit: "Max results",
    },
  },

  // =========================================================================
  // context — memory/conversation pressure management. The standing order:
  // CHECK PRESSURE BEFORE any 3+ step task.
  // =========================================================================
  context: {
    description: `BEFORE COMPLEX TASKS: check context pressure first. Prevents performance degradation before it happens.

MODES:
  compress      — Compress old nodes into higher-level summaries. RUN WHEN >60% FULL
  llm_compress  — LLM-powered compression with richer summaries (uses session LLM)
  check         — Check memory token usage vs context limit. USE BEFORE 3+ STEP TASKS
  total_tokens  — Full token analysis: memory + conversation + cache
  inject        — Inject relevant memories with token budget management
  middle_term   — Retrieve pre-compaction context snapshots
  recall        — Recall stored context archived during compaction
  cache_status  — View working memory cache (recently accessed nodes)
  tool_stats    — Tool call statistics: cost, duration, success rate
  session_stats — Current session statistics

WORKFLOW:
  check → compress (if >60%) → llm_compress (for important nodes) → recall/middle_term (after compaction)

TIP: context(mode="check") at the START of every complex task (>3 steps).
TIP: If >60%: compress immediately. If >80%: critical — stop and compress.
TIP: After compaction: context(mode="recall") to recover archived state.`,
    args: {
      mode: "Which context operation to perform",
      scope: "all (default), global, or project",
      level: "Compression level filter",
      dry_run: "Preview what would happen without writing",
      force: "Force the operation past safety guards",
      project_name: "Filter to a specific project",
      threshold: "Compression threshold 0-1 (mode=compress)",
      node_ids: "Explicit node ids to operate on",
      session_id: "Session id (mode=middle_term)",
      include_messages: "Include message payloads in the result",
      query: "Search/recall query",
      maxTokens: "Token budget for injection/recall",
      maxNodes: "Max nodes to return",
      maxLevel: "Max compression level to traverse",
      minConfidence: "Minimum confidence filter 0-1",
      budgetMode: "dynamic (default) or strict token budgeting",
      includeConfidential: "Include confidential-marked nodes",
      costWeight: "Relative cost weight for ranking",
      debug: "Verbose diagnostics in the output",
      fallbackMessage: "Message returned when nothing matches",
      sessionId: "Session id (mode=recall)",
      limit: "Max results",
    },
  },

  // =========================================================================
  // learn — verification/quality loop. Standing orders: reflect+distill at
  // END OF SESSION, verify after storing anything important.
  // =========================================================================
  learn: {
    description: `END OF SESSION: run reflect → distill to extract rules from mistakes. WEEKLY: run dashboard for health check.

MODES:
  reflect           — Analyze a session to create lesson nodes from failures. RUN WHEN SESSION ENDS
  distill           — Extract actionable rules from lesson nodes. ALWAYS RUN AFTER REFLECT
  verify            — Certify that a memory node's information is correct (boosts confidence). Args: id OR label (node_id is NOT accepted)
  rate              — Rate a node's usefulness (helps retrieval quality). Args: id OR label + helpful=true|false
  stats             — Fractal memory statistics (nodes per level, compression ratios)
  dashboard         — Visual overview: top nodes, type distribution, compression health
  temporal_edges    — Explore conversation flow (NEXT/DURING_SESSION edges)
  extract_patterns  — Find cross-node patterns, create summary nodes
  injection_stats   — Injection efficiency metrics
  injection_feedback — Rate injected memories for quality

WORKFLOW:
  reflect → distill (improve rules) | verify → rate (improve quality) | stats → dashboard (health check)

TIP: learn(mode="reflect") + learn(mode="distill") at END OF SESSION — never skip.
TIP: learn(mode="verify") after storing anything important — builds confidence over time.
TIP: learn(mode="dashboard") WEEKLY — catch problems before they compound.`,
    args: {
      mode: "Which learning/quality operation to perform",
      scope: "Scope for verify/rate (default project) — separate from the label",
      id: "Node UUID — for verify/rate the node is identified by id OR label (node_id is NOT accepted)",
      label: "Exact label as stored (e.g. rule:mandatory:memory) — do NOT prepend project:/global:",
      project_name: "Filter to a specific project",
      reflect: "Shorthand for mode=reflect",
      session_id: "Session to analyze (mode=reflect)",
      dry_run: "Preview without writing",
      use_llm: "Use the session LLM for richer analysis",
      helpful: "true/false — did this node help? (mode=rate)",
      usefulness_score: "Explicit usefulness score 0-5 (mode=rate)",
      limit: "Max results (1-100)",
      show_tree_depth: "Include tree depth in stats output",
      show_embedding_coverage: "Include embedding coverage stats",
      node_id: "Legacy alias for id (mapped automatically for verify/rate)",
      direction: "Temporal edge direction: outgoing/incoming/both",
      edge_type: "Filter by edge type",
      upvotes: "Upvote count (mode=injection_feedback)",
      downvotes: "Downvote count (mode=injection_feedback)",
      task_outcome: "Task outcome: success/partial/failed (mode=injection_feedback)",
      needed_nodes: "Nodes that were needed but missing (mode=injection_feedback)",
    },
  },

  // =========================================================================
  // journal — cross-session decision log. Also carries the "disabled" text
  // shown when journal.enabled is false.
  // =========================================================================
  journal: {
    description: `AFTER COMPLETING SIGNIFICANT TASKS: preserve decisions and context across sessions.

MODES:
  write   — Create a new journal entry. USE AFTER completing significant tasks
  read    — Read a specific journal entry by ID
  search  — Search entries by semantic similarity, tags, or project
  migrate — Import existing file-based journal entries into memory nodes

WORKFLOW:
  write (capture) → search (find) → read (review)

TIP: journal(mode="write") after every significant task — ensures session continuity.
TIP: Add descriptive tags to every entry — they power search and cross-session retrieval.`,
    args: {
      mode: "Which journal operation to perform",
      title: "Entry title (mode=write)",
      body: "Entry body markdown (mode=write)",
      tags: "Comma-separated tags (mode=write) — power search",
      id: "Entry id (mode=read)",
      text: "Search text (mode=search)",
      project: "Project filter (mode=search)",
      limit: "Max results (mode=search)",
      offset: "Pagination offset (mode=search)",
    },
  },
  journalDisabled: {
    description: "Journal tool — journal is disabled in config.",
    args: {},
  },

  // =========================================================================
  // graph — AST code-relationship explorer. The pitch: use it INSTEAD of
  // grep/glob/read (token cost). Relations list must stay in sync with
  // executeGraphTool in src/tools/graph.ts.
  // =========================================================================
  graph: {
    description: `USE INSTEAD OF grep/glob/read — 10-100x more token-efficient for code exploration.

WHEN TO USE (ordered by priority):
  BEFORE editing —      callers(relation="callers", name="<fn>") who depends on this
  INSTEAD OF grep —     search(relation="search", query="<name>") finds symbols at ~1% the token cost
  AFTER a symbol —      callees(relation="callees", name="<fn>") what does it call
  Change impact —       dependents(relation="dependents", file="<path>") who imports this
  Trace deps —          call_chain(relation="call_chain", name="<fn>", depth=3) transitive callers
  INSTEAD OF read —     imports(relation="imports", file="<path>") understand a file's role
  Explore —             explain(relation="explain", id="<node-id>") all neighbors
  Shortest path —       path(relation="path", from="<id>", to="<id>") dep chain between nodes

QUERY RULES (empty results usually mean wrong query shape, NOT an empty graph):
  search is SUBSTRING match on symbol name or file path — pass ONE short token
  (a function/class name or filename stem), never a sentence:
    ✓ query="searchByEmbedding"   ✓ query="sqlite"   ✗ query="how does auth verify JWT"
  If a search returns [], retry with a shorter substring (drop prefixes like
  "get"/"use"/"is", try camelCase halves) before falling back to grep.
  callers/callees need the symbol NAME as written in code (class or function);
  for Svelte/React components try the file path with imports/dependents instead.

Relations:
  callers     — who calls this symbol name?
  callees     — what does this symbol call?
  call_chain  — transitive callers up to N depth (BFS)
  imports     — what modules/paths does this file import?
  dependents  — what files import this module/path?
  search      — find graph nodes by name or file path (substring, single token)
  explain     — get all neighbors of a graph node by ID
  path        — shortest path between two nodes by ID`,
    args: {
      relation: "Which relation to resolve",
      name: "Symbol name EXACTLY as written in code (callers/callees/call_chain)",
      file: "File path (imports/dependents) — project-relative or absolute",
      depth: "Max depth for call_chain",
      query: "Short single token for search (substring match — NOT a sentence)",
      from: "Start node id for path",
      to: "Target node id for path",
      id: "Node id for explain",
      limit: "Max results",
    },
  },

  // =========================================================================
  // refactor — impact analysis + safety-wrapped file mutations. Two hard
  // rules the description must keep: dryRun defaults to TRUE (nothing is
  // written without dryRun:false), and impact is read-only (mutations only
  // via apply/undo). Relations/modes list must stay in sync with
  // executeRefactorTool in src/tools/refactor.ts.
  // =========================================================================
  refactor: {
    description: `Refactoring tool — impact analysis (read-only) + safety-wrapped file edits. Two hard rules:
  1. ALWAYS start with mode="impact" to see blast radius before changing anything.
  2. apply is DRY-RUN BY DEFAULT — it writes nothing until you pass dryRun:false.

Modes:
  impact  — read-only blast radius for a symbol OR a file. Returns definitions,
            graph callers, exact textual occurrence sites (file:line counts),
            export status, importers, and a risk verdict (low/medium/high) with
            notes (ambiguity, cross-file reach, graph staleness). NEVER writes.
  apply   — apply literal find/replace ops with the safety wrapper. Default
            dryRun:true returns a unified diff and touches nothing. With
            dryRun:false: every file is backed up to .refactor-backup/<ts>/
            FIRST, then written, then optionally verified (verifyCommand, e.g.
            "bun test") — verification failure auto-restores the backup.
            All-or-nothing: any stale/invalid op aborts the whole batch.
  undo    — restore files from a backup (newest by default, or backup=<name>).
  backups — list available backups (backup="clear" deletes them all).

Workflow for a rename/refactor:
  1. refactor(mode="impact", symbol="oldName")   → risk + exact sites
  2. build ops: [{file, find, replace, count}]   → count = occurrences from step 1
  3. refactor(mode="apply", ops, dryRun)         → read the diff (default!)
  4. refactor(mode="apply", ops, dryRun:false, verifyCommand="bun test")
  5. if verify fails it restores itself; otherwise undo with mode="undo"`,
    args: {
      mode: "impact | apply | undo | backups — start with impact",
      symbol: "Target symbol name for mode=impact (e.g. \"renameUser\")",
      file: "Project-relative file path for mode=impact (alternative to symbol)",
      ops: "mode=apply: [{file, find, replace, count?}] — literal find/replace, count guards against stale plans",
      dryRun: "mode=apply: default TRUE (diff only, no writes). Pass false to actually write.",
      verifyCommand: "mode=apply with dryRun:false: command run after writing (e.g. \"bun test\"); non-zero exit auto-restores the backup",
      backup: "mode=undo: backup name to restore (default newest). mode=backups: \"clear\" deletes all backups.",
    },
  },

  // =========================================================================
  // skeletonize — structure-only read of large files (~10% of full-read cost).
  // Usage died after Sep 2026 — instruction now LEADS with the mandatory
  // trigger (before first read) instead of an optional TIP at the end.
  // =========================================================================
  skeletonize: {
    description: `BEFORE READING ANY FILE >200 LINES — call skeletonize(path) FIRST, then read only the sections you need with offset/limit. Skipping this wastes ~10x the tokens on full reads.

What it returns: imports (first 15) + every function/class/enum/interface/trait/struct declaration with line numbers and nesting depth — enough to locate any symbol without loading the file body.

WORKFLOW:
  1. skeletonize(path="/abs/path/file.ts")   → structure map (~10% of read cost)
  2. pick the line range you actually need
  3. read(path, offset=<line>, limit=<n>)    → only that section

Supports 32 languages: TypeScript, JavaScript, Python, Rust, Go, Java, Ruby, PHP, C/C++, C#, Swift, Kotlin, Scala, Bash, CSS, HTML, JSON, YAML, Markdown, SQL, Lua, Perl, R, Dart, Zig, Elm, Clojure, Elixir, Haskell, OCaml, HCL, Protobuf, GraphQL, Sass, SCSS, Less, Dockerfile, Make, CMake, TOML.

NOTE: files ≥ autoSkeletonizeMinLines (300) get a skeleton auto-injected after a normal read anyway — skeletonize BEFORE that first read to get the same map at a fraction of the cost.`,
    args: {
      path: "Absolute path to the source file to skeletonize",
    },
  },

  // =========================================================================
  // memory_session_messages — find which messages cost the most context so
  // archivecontext targets pay off.
  // =========================================================================
  memory_session_messages: {
    description: `List the messages in the current session ordered by how much context they consume (largest first), and optionally search message content. Sizes use ONE tokenizer (part-payload estimation over text, reasoning, tool outputs and file contents — the same numbers the digest flags and archivecontext floors on), so minTokens filters exactly what each line displays. Useful to find which messages are worth compressing with archivecontext, or to locate a specific tool output / reasoning trace by content.

Args:
  limit: max number of messages to return (default 10)
  pattern: optional substring to search across message content (text, reasoning, tool outputs, file contents); only matching messages are returned
  minTokens: optional lower bound on message size in tokens (default 0) — applied to the same count shown per message
  offset: pagination offset into the size-sorted result (default 0) — combine with limit to page; the header shows "X–Y of Z matching"
  messageId: direct-fetch mode — return exactly ONE message (full text payload) by its raw id instead of the list; use to verify an id still exists and get its exact current size`,
    args: {
      limit: "Max number of messages to return (default 10)",
      pattern: "Substring to search across message content",
      minTokens: "Minimum message size in tokens (same count the list displays)",
      offset: "Pagination offset into the size-sorted matches (default 0)",
      messageId: "Direct-fetch: return only this message by raw id (full payload) instead of the list",
    },
  },

  // =========================================================================
  // mcp_memory — the MCP server's own memory tool (different surface than the
  // plugin's `memory`: 7 modes incl. stats, no drilldown/replace). Kept here
  // so MCP text is edited alongside plugin text.
  // =========================================================================
  mcp_memory: {
    description: `Multi-mode memory tool for storing and retrieving knowledge.

MODES:
  search    — Find relevant memories by keyword (text, embedding, or bm25)
  get       — Get a specific node by ID
  fetch     — Get a node by exact label
  list      — Survey available nodes with optional filters
  stats     — Get memory statistics
  set       — Create or update a memory node
  delete    — Delete a memory node by ID

WORKFLOW: search → get/fetch → set/delete`,
    args: {
      mode: "Which memory operation to perform",
      query: "Search query (required for search mode)",
      search_mode:
        "Search mode (search only): hybrid = semantic+BM25 RRF fusion (default), bm25 = keyword FTS5, text = LIKE match",
      id: "Node ID (required for get, delete)",
      label: "Node label (required for fetch, set)",
      level: "Filter by compression level (list only)",
      type: "Filter by node type (list only)",
      limit: "Max results (list, search only)",
      offset: "Pagination offset (list only)",
      content: "Node content (required for set)",
      importance: "Importance (set only)",
      metadata: "JSON string of metadata (set only)",
    },
  },

  // =========================================================================
  // mcp_graph — MCP server's graph tool. Shorter than the plugin `graph`
  // description (MCP clients have less room) but the relations list is the
  // same contract — keep both in sync with executeGraphTool.
  // =========================================================================
  mcp_graph: {
    description: `Navigate the code graph (AST symbols + call/import edges).
Use BEFORE editing a function to check callers. Use AFTER finding a symbol to trace its dependencies.

Relations:
  callers     — who calls this symbol name?
  callees     — what does this symbol call?
  call_chain  — transitive callers up to N depth (BFS)
  imports     — what modules/paths does this file import?
  dependents  — what files import this module/path?
  search      — find graph nodes by name or file path
  explain     — get all neighbors of a graph node by ID
  path        — shortest path between two nodes by ID`,
    args: {
      relation: "The type of graph query to perform",
      name: "Symbol name (required for callers, callees, call_chain)",
      file: "File path (required for imports, dependents) — project-relative or absolute",
      depth: "Max depth for call_chain (default 5)",
      query: "Search query (required for search)",
      from: "Source node ID (required for path)",
      to: "Target node ID (required for path)",
      id: "Node ID (required for explain)",
      limit: "Max results (default 50 for search, 200 for others)",
    },
  },
} satisfies Record<string, ToolInstruction>;

/** Keys of {@link TOOL_INSTRUCTIONS} — use for typed lookups in tools. */
export type ToolInstructionKey = keyof typeof TOOL_INSTRUCTIONS;
