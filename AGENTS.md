# opencode-fractal-memory

Plugin providing infinite context memory for OpenCode via SQLite, embeddings, and BM25 hybrid search.

## Architecture

- **Layers**: domain ports (`src/domain/ports/`, interfaces only) ← infrastructure (`src/storage/`, `src/infrastructure/`) ← application logic (`src/application/`) ← plugin adapters (`src/plugin/hooks/`); composition root `src/infrastructure/composition-root.ts`.
- **Storage**: SQLite (`~/.config/opencode/memory.db`), sqlite-vec brute-force cosine on `memory_nodes.embedding_blob` (`src/infrastructure/vector/sqlite-vec-adapter.ts`; `hnsw-index.ts` fallback), FTS5 BM25; n:m parent hierarchy in `node_edges` (v42) + `kind='references'` link edges (v43 backfill) — **edges are the read source** (navigation, drilldown, `/api/nodes`, hub children, `getLinkedNodes`); `parent_ids` JSON and `memory_links` remain dual-written caches (drops deferred).
- **Hooks** (`tool.execute.before`/`after`, `experimental.chat.*.transform`, `chat.message`, `event`): 25 handlers in `src/plugin/hooks/`, orchestrated by `src/plugin/hooks.ts`.
- **Round-end signal**: opencode 2.x NEVER emits `session.idle`/`session.status` (proven `64a696d`) — the only reliable round-end hook is `session.execution.succeeded` with `{sessionID}` under `data`. `runIdleTasks(...)` (`src/plugin/hooks/events.ts`) runs intent capture (records EVERY `intent:` line per turn — `extractIntentLines`, dedupe `(message_id, raw_text)`) / auto-lessons / auto-capture behind 3 triggers with 20 s per-session dedup and end-stamps `session_metrics`.
- **Entry (V2-only)**: `src/plugin/index.ts` → `default { id, setup }` (V1 removed 2026-10-22, never again); `setup(ctx)` registers on domains, `createCore(directory, client)` builds the shared core once. Payload mapping `src/plugin/registration.ts`, message normalization `src/plugin/messages.ts`, hook contract `src/plugin/hooks/types.ts`, `isUsableSessionID()` (`ses_` prefix) in `src/plugin/session-api.ts`.
- **Management app**: one server `http://localhost:8788` (port `management.sveltePort ?? management.port ?? 8788`) serving Svelte UI (`frontend/build/`) + API (`src/management/routes.ts`); legacy Alpine UI `:8787` removed 2026-10-01.
- **Config**: `~/.config/opencode/opencode-mem.json`, Zod schema `src/infrastructure/config/config.ts`.
- **Logging**: per-feature logs at `~/.config/opencode/logs/` — `memory-plugin.log`, `compress.log`, `sessionlog.log`, `graph.log`, `graph-usage.log` (`src/logging.ts`).

## Features (details: [docs/features.md](docs/features.md))

Index only — read `docs/features.md` before editing a feature's implementation.

| Feature | Entry point / key rule | Impl |
|---|---|---|
| Command output compression | `tool.execute.after` for `shell`, gated by `isCommandTool` (never `=== "bash"`) | `src/application/command-compression/` |
| Output token control | `experimental.chat.system.transform` — pressure-aware concise-output rule | `src/application/output-token-control.ts` |
| Re-read elimination | `tool.execute.after` for `read` — delivery MUST live in `tool.after` (`tool.before` drops `output`) | `src/application/re-read-elimination.ts` |
| Auto graph hints | `tool.execute.after` for grep/glob/search + shell queries → `# Also in code graph:` block | `src/plugin/hooks/graph-search-hint.ts` |
| Auto-skeletonize | `tool.execute.after` for `read` ≥ `autoSkeletonizeMinLines` (default 300) | `src/plugin/hooks/graph-context.ts` |
| Auto-retrieve | P1 `experimental.chat.messages.transform` auto-inject (pressure-aware thresholds, normalized cache key, hydrate∥search overlap) + P2 `memory_search` rerank rewrite (fail-closed gate, refine budget 1/session, Phase 4 ⑥⑦: wide-retrieve union + pre-gate skip rule + kRerank cap + 500-char pre-truncation); per-stage `stage_timings` (v41) | `src/application/auto-retrieve/`, `src/plugin/hooks/messages-transform.ts` |
| Subagent gate | `session.context` — gated child sessions skip ALL injection handlers + strip `setup.toolMap` tools; fail-open `createSubagentGate` (cached parentID/agent mode, forks never gated); `subagentExemptAgents` = tools-only exemption; `subagentInjections` default false = gate ON | `src/plugin/hooks/subagent-gate.ts` |
| Injection visibility | `[memory-plugin:*]` markers + per-turn digest + `injection_metrics` persistence | `src/application/injection-visibility.ts`, `src/plugin/hooks/injection-digest.ts` |
| Memory categorization | `type` → category/supertype; intent-aware search boosting (debug/read/edit) | `src/storage/search.ts` |
| Dot nodes | `type:"dot"` — sticky, embedding skipped; diagrams browsed, not retrieved | `src/storage/queries/nodes.ts`, `src/tools/core.ts` |
| Node edges (n:m) | `node_edges` junction (v42): `from_id`=child → `to_id`=parent, `kind='parent'`, cycle-guarded; **all readers edge-backed** (R1–R5: navigation/drilldown walkers, `/api/nodes`+`/api/links` via `getParentsMany`, `project_hub network`, `getLinkedNodes`) + `kind='references'` from `memory_links` (v43 backfill + dual-write mirrors, R1 label resolver on create); `parent_ids` JSON / `memory_links` = write-only caches (drops deferred to v44) | `src/storage/queries/node-edges.ts`, `src/storage/migrations/definitions.ts` |
| Skill tool | `skill` mode=`list`/`load`/`create`/`update` over `type=skill` nodes (skills = memory nodes, native `~/.config/opencode/skills/` emptied 2026-12-27); mgmt tab `/skills` | `src/tools/skill.ts`, `src/management/routes/skills.ts`, `frontend/src/routes/skills/` |
| Purpose-centric lessons | round-end failed tools → deduped `lesson:` node (`autoLessons`, failure-signature dedup) | `src/application/lesson-extraction.ts` |
| Loop guard | 3 identical failures → one `[memory-plugin:loop-guard]` redirect; never stops the turn (`maxNudges` 1/turn) | `src/plugin/hooks/loop-guard.ts` |
| Refactor tool | `impact` read-only; `apply` dry-run default, backup + verify, all-or-nothing; `undo`/`backups` | `src/application/refactor/`, `src/tools/refactor.ts` |
| Auto work capture | round-end successful edits → `work:` node (`autoCapture`, per-session cap) | `src/application/work-capture.ts` |
| Intent usefulness-vector | 8-intent classifier + per-node `intentVector`; capture records EVERY `intent:` line per turn (`extractIntentLines`, dedupe `(message_id, raw_text)`); ranking weight parked at 0 (2026-12-26 — the 0.05 activation regressed the SWE ce gate tie; capture stays intact) | `src/domain/ranking/intent-dist.ts`, `src/application/intent-observer.ts` |
| Compaction capture bounds | 12 KB total / 2 KB per entry caps; `embedding: null` in hook (no ONNX mid-turn) | `src/plugin/hooks/compaction.ts` |
| Archive lifecycle | `archivecontext` → `contexthistory:*` chain nodes, 7-day TTL (`contextCompression.historyTtlDays`, default 7 since 2026-12-26) + `runHistorySweep` (startup + 24 h) | `src/application/context-compression/sweep.ts`, `src/application/context-compression/archive-core.ts` |
| Ranking module | **RRF fusion default `DEFAULT_RRF_K=60`** (won the 2026-12-26 A/B; config `ranking.rrfK`, 0 = linear opt-out; eval `RANK_RRF_K=0` = linear arm); linear model = semantic .45 / bm25 .22 / quality .13 / confidence .05 / usefulness .05 / cost .1 / intent 0 (intent gate parked 2026-12-26; recency = tiebreak) | `src/domain/ranking/` |
| Code graph | `graph` tool; tree-sitter WASM in fresh subprocesses; freshness gate on `shell` (`ensureGraphFresh`) | `src/application/graph/`, `src/tools/graph.ts` |
| Brain mesh 3D | Desikan-Killiany GLB atlas + brain layout in the visualize tab | `scripts/build-brain-glb.ts` |
| TUI sidebar | `src/tui.tsx` — discovery via `tui.json` (global/project, NEVER inside the package) | `src/tui.tsx` |
| Dream-RSI | round-end rerank-strategy replay/selection with holdout split + win-set discipline | `src/application/dream-rsi/` |
| Cross-encoder rerank | local ONNX `ms-marco-MiniLM-L-6-v2`; `rerank_mode` arg / `ollama.strategy` config | `src/infrastructure/llm/cross-encoder.ts` |
| SWE-ContextBench eval | 99-query HitRate@K/MRR suite (slow — excluded from `bun test`, `test:full`/`test:slow` run it) | `src/storage/search.swecontext.test.ts` |
| Purpose-type migration scripts | label-prefix/id → type reclassification (`--dry-run` preview, `--force` apply) | `scripts/reclassify-purpose-*.ts` |

## Codebase Layout

| Directory | Role |
|---|---|
| `src/domain/ports/` | Hexagonal ports — interfaces only (`MemoryStore`, `NodeRepository`, `SessionTracker`, …); `src/domain/ranking/` = pure ranking core (weights/features/fusion/intent/pipeline/intent-dist + recency/quality/intent-vector helpers), `src/domain/node-class.ts` = `isDumpNode` — all moved down 2026-12-27 so storage no longer imports application |
| `src/storage/` | Persistence: `sqlite.ts` (store), `queries/` (SQL modules), `migrations/`, `DbProvider.ts` (connection + scope paths), `persistence/sqlite/` (Sqlite*Store port implementations — moved down from `src/infrastructure/` 2026-12-27 to break the storage↔infrastructure cycle) |
| `src/application/` | Domain logic: command-compression, auto-retrieve, graph, injection-visibility, … |
| `src/infrastructure/` | Composition root, config, LLM adapters (ONNX/embeddings/cross-encoder/ollama), vector index (`vector/hnsw-index`, `sqlite-vec-adapter`); imports storage only from the composition root (wiring), never the reverse |
| `src/plugin/` | OpenCode adapter: `index.ts` (entry), `hooks.ts` (orchestration), `hooks/` (handlers), `tools/` |
| `src/tools/` | Agent-facing tools: consolidated memory/context/learn/journal, graph, mcp |
| `src/management/` | Dashboard server: `routes.ts`, `helpers.ts`, `router.ts`, `backup-ops.ts` (standalone entry is `src/management-standalone.ts`, src root) |
| `frontend/build/` | Dashboard UI (SvelteKit static build, served by management-standalone) |

## Agent Tools (quick reference)

Tool text propagates through ONE path: `src/tools/tool-instructions.ts` (`TOOL_INSTRUCTIONS` — single source for every registered tool's `description` + arg `.describe()`) → `createToolMap` (`src/plugin/tools.ts`) → the model's tool list. Never inline instruction text in a tool definition — edit the tool's `TOOL_INSTRUCTIONS` section instead.

| Tool | Reach for it when |
|---|---|
| `memory` (+ aliases `memory_search`/`memory_fetch`/`memory_get`/`memory_set`) | ANY node CRUD — **search first, before every edit/bash**; `drilldown` for full context after a hit; never bash+sqlite3 |
| `project_hub` | navigating/writing the project hub tree (see below) |
| `learn` | `verify`/`rate` a node after storing it, `reflect` to distill a lesson, `stats`/`injection_stats` for feedback |
| `context` | **before 3+ step tasks**: `mode=check` pressure first; `compress` when >60% full; `inject`/`recall`/`middle_term` to load context |
| `archivecontext` | prune the live conversation (ARCHIVE default — recoverable; `delete=true` is irreversible). **`allFlagged:true` ONLY when ALL context should be archived** — it sweeps the whole session incl. the current task, so established context/work would be gone from the live conversation; prefer targeted `messageIds`/`range` |
| `expand` | retrieve a stashed tool output via its `[Original stashed — cat <path>]` ref |
| `memory_session_messages` | find the biggest messages worth compressing / search past tool outputs by content |
| `journal` | persistent dev journal (`write`/`read`/`search`) |
| `graph` | code relationships before/after edits — see Graph Tool Usage below |
| `skeletonize` | structure map BEFORE reading any file >200 lines |
| `refactor` | blast radius first (`mode=impact`, read-only); `apply` is dry-run by default |
| `skill` | discover/load/create/update skill nodes (`type=skill`) — `list` first, `load` when relevant |
| `mcp_memory` / `mcp_graph` | the MCP server's equivalents (same stores, own instruction text) |

## Project hub — how it works

The hub is a **positioned tree** of memory nodes, not a flat list: **L0** = `fact:opencode-fractal-memory-hub` (one per project — its children index the L1 branches), **L1** = `arch:*`/`convention:*` topic branches (storage, ranking, code graph, hooks, mgmt app, …), **L2** = leaves (`lesson:`/`fix:`/`decision:`/`knowledge:`).

- **Read**: `project_hub(mode="network")` for the live tree shape; `project_hub(mode="drilldown", label=…)` or `memory(mode="drilldown", label=…)` to walk root → leaf. Start from the hub label above when you don't know where a topic lives.
- **Write**: `project_hub(mode="set", parent_ids=…)` — **position is CENTRAL: search + network FIRST, pick the right parent, then set**; a wrong position (or a label missing the hub network) means the node will never be found from the top. `set` enforces `summary` + `keywords` (BM25 ×2) and auto-links `parent_ids → hub`.
- Labels are stored bare — never prepend `project:`/`global:`; scope is the separate `scope` arg.

## Side findings — unrelated problems go to memory

Unrelated problems you notice **while** doing a task (a bug elsewhere, stale docs, a broken test in another module) are saved to memory, not followed mid-task: write a short follow-up node — `memory(mode="set", type="task", …)` for a TODO or `learn(mode="reflect")` for a lesson — with a concrete label and file/fn pointers as tags, then **finish the current task** and leave pickup to a later session (a `task:*` node with TTL is the standing pattern). Dropped observations are lost forever; a node costs seconds. Auto-capture (`work:` nodes) and auto-lessons record the current round's outcomes, but side findings outside the round's scope are YOURS to persist.

## Graph Tool Usage

Before editing a function, use `graph` with `relation=callers name=<function>` to know what depends on it. After finding a symbol, use `relation=callees` or `relation=call_chain depth=3` to trace dependencies. Use `relation=dependents file=<path>` for change impact analysis. All results are JSON with a `truncated` field indicating if results were capped.

## Development Install (critical — register the repo path or it won't load)

**The live server plugin is the repo itself**: OpenCode 2.x `plugins` accepts an absolute directory and resolves it through the package's `exports` map, and `scripts/dev-install.ts` (`ensureGlobalRegistration()`) registers `REPO_ROOT` — deliberately *stripping* stale entries (bare npm spec, package-cache paths, `~/.config/opencode/node_modules` copies, absolute `dist/*.js` paths — they all end in "Plugin failed" popups). Beacon: `PLUGIN_LOADED_FROM` in `~/.config/opencode/logs/memory-plugin.log` shows `resolvedDir` = the repo path. The cache copy under `~/.cache/opencode/packages/opencode-fractal-memory@latest/` is still synced by the script (npm-pack compatibility + TUI spec resolution) but the **server hook/tool code runs from the repo's `dist/`**:

```bash
bun run dev-install                # build + clean + sync cache + register repo path
bun run dev-install --skip-build   # skip tsc, just sync
```

Then **restart OpenCode** — the running process holds the module cache in memory; disk edits have no effect until restart.

What the script does (scripts/dev-install.ts) — bullets:
- builds (`bun run build`, unless `--skip-build`)
- wipes + re-syncs the cache target and the legacy `~/.config/opencode/node_modules` copy
- symlinks the package into `~/.config/opencode/node_modules/` and `<project>/.opencode/node_modules/` so the TUI `tui.json` npm spec `opencode-fractal-memory` resolves (TUI details: docs/features.md)
- runs `ensureGlobalRegistration()` (writes `REPO_ROOT` into `opencode.json` + `cli.json`, merge-preserving, stripping stale fractal-memory entries)
- prints the installed version + a RESTART REQUIRED warning, and fails with a non-zero exit if `dist` is missing from the cache
- `scripts/postinstall.cjs` does the same for regular `npm install` consumers

VS Code: use the "Dev Install Plugin (build+clean+sync)" launch config in `.vscode/launch.json`.

**First-time install (if `@yomguithereal/helpers` or `graphology-indices` errors still occur after `bun run dev-install`):**
```bash
CACHE=~/.cache/opencode/packages/opencode-fractal-memory@latest/node_modules/opencode-fractal-memory
cd "$CACHE"
npm install --no-save graphology graphology-communities-louvain graphology-shortest-path graphology-traversal  # npm only for the consumer cache bootstrap — the repo itself is bun-only (see the bun rule below)
```

Then restart OpenCode.

**Verify the live install** (after restart): `grep "PLUGIN_LOADED_FROM" ~/.config/opencode/logs/memory-plugin.log` — the `resolvedDir` must point at the repo path registered in `~/.config/opencode/opencode.json`. If it points at the cache or `~/.config/opencode/node_modules`, a stale registration survived — re-run `bun run dev-install` and restart.

## Frontend (frontend/ — management UI at :8788)

**Before editing anything under `frontend/`, read [docs/svelte-insights.md](docs/svelte-insights.md)** — stack versions, mandatory Skeleton `preset-*`/`Accordion`/`Dialog` rules, runes patterns, and the Three.js/GLB gotchas live there. Always run the Svelte MCP flow (`svelte_list-sections` → `svelte_get-documentation` → `svelte-autofixer`) before sending frontend code; playground links only after user confirmation, never for files written to `frontend/`.

## Coding Paradigms

- **No `I` prefix on interfaces** — `MemoryStore`, `NodeRepository`, `SessionTracker`
- **`exactOptionalPropertyTypes: true`** — optional params use `param?: Type | undefined`; callers omit, don't pass `undefined`
- **Zod v4 at external boundaries only** — parse at I/O edges (`CreateNodeInput`), not on internal calls (trusted code)
- **`Record<string, unknown>` over `any`** — for dynamic objects; `unknown` for catch clauses, callback params. Exceptions: `wrapWithTracking(toolDef: any)`, `Bun.spawn` flags in `management-server.ts` (no viable type)
- **Hexagonal architecture** — ports in `src/domain/ports/`, pure domain logic in `src/domain/` (ranking core `src/domain/ranking/`, `node-class.ts`), implementations in `src/storage/` + `src/infrastructure/`, use-case logic in `src/application/`, adapters in `src/plugin/hooks/`; layers only import downward (storage/application → domain, never back)
- **Composition-root** — `src/infrastructure/composition-root.ts`: split by concern (`initializeStore`, `ensureAssets`, `initializeConfig`, `maybeStartManagement`)
- **Interfaces + free functions over abstract classes**
- **Test mocks: typed partials, no `as any`** — use `as unknown as Type` or `Record<string, unknown>`

## Linting, Tests, Rules

```bash
bun run lint              # oxlint — must stay at 0 errors, 0 warnings
bun run lint:fix          # auto-fix (--fix-dangerously)
bun run typecheck         # tsc --noEmit
bun run test:essential    # essential suite (bun test) — fast by default (~15s, 98 files). The two slow benchmark evals (search.loco.test.ts ~5min, search.swecontext.test.ts ~4min) are excluded via pathIgnorePatterns in bunfig.toml
bun test                  # same as test:essential
bun run test:full         # full suite — everything including slow benchmark evals (100 files, ~9min). Uses --path-ignore-patterns 'zz-none' to clear the toml exclusion (CLI replaces toml value entirely)
bun run test:slow         # benchmark evals only — the two slow files (needs the 'zz-none' override too: positional filters can't re-include toml-pruned files)
bun run test:coverage     # coverage run
```

- **bun is the SINGLE package manager** (decision 2026-12-16) — never run `npm install` in this repo. `bun.lock` is the only lockfile; root + frontend `package-lock.json` were deleted (no consumers: no `npm ci`, no Dependabot, CI installs via `bun install`) and `package-lock.json` is in `.gitignore`. npm appears only as the CI publish vehicle (`npm publish` in `publish.yml`) and in consumer-facing install docs.

- **The server plugin loads from the REPO PATH registered in `opencode.json`** (written by `ensureGlobalRegistration` in `scripts/dev-install.ts`) — beacon-proven via the `PLUGIN_LOADED_FROM` startup log (see `memory-plugin.log`); stale entries (npm spec, cache paths, `~/.config/opencode/node_modules`) are stripped as they cause "Plugin failed" popups. The cache copy is kept for npm-pack compat + TUI spec resolution only. Never hand-edit registrations — use `bun run dev-install`
- Run `bun run lint` before committing — must be 0 errors, 0 warnings
- Migration version in `definitions.ts` must increment; never modify existing migrations; bump `CURRENT_VERSION` in `src/storage/migrations/index.ts` to match
- After schema migrations that add columns: update ALL explicit SELECT column lists (querySearchText, querySearchBM25) AND mapNode in routes.ts AND NodeLike in helpers.ts AND computeStats aggregations
- When adding new log files: add write function to `src/logging.ts`, register in section map, create file path constant
- `verifyNode` must update both confidence AND verification_count in the same SQL UPDATE — diminishing returns `+0.2/(1+verificationCount)`
- `source` set on ALL node creation: `manual`, `tool_result`, `auto_extract`, `web_search`, `reflection`, `llm_compress` — **ENFORCED, not advisory** (plan:enforce-node-creation-invariants): `CreateNodeInput.source` is required (L1, tsc), `queryCreateNode` throws on missing/empty source (L2 storage backstop), migration v44 backfilled historical NULLs (L3), conformance tests pin both (`src/storage/source-invariant.test.ts`, `src/storage/migrations.test.ts` v44 describe)
- Source-of-truth linking: encode verification pointers as tags (`file:`, `fn:`, `commit:`, `line:`, `test:`, `cmd:`) on every node — searchable via `tagsFilter`
- Use the `memory` tool for ALL node CRUD — never bash+sqlite3 (triggers compression overhead)
- `archivecontext(allFlagged:true)` is a WHOLE-SESSION archive, never a default — it includes the current task's messages, so established context/work for the running task would be gone from the live conversation (recoverable only via `memory fetch`); prefer targeted `messageIds`/`range`, and ignore digest nudges that suggest it mid-task. Archives are kept `contextCompression.historyTtlDays` (default 7 days) and then auto-purged by the history sweep (`runHistorySweep`) — long-term content belongs in `memory(mode="set")`
- Management app config fields: `id` = kebab-case in HTML, load/save in app.js with same pattern
- Strategy names in `strategy.ts` registry entries must be short strings (ls, test, grep, git-status, git-log, git-diff, git-quick, truncate, generic)
- **Dream-RSI ratings sweep**: `sweepNodeRatings` (`src/application/dream-rsi/node-sweep.ts`) promotes nodes with consistently helpful usage (ratio > 0.8 and > 10 uses), demotes consistently unhelpful ones (ratio < 0.15 and > 20 uses), and supersedes stale unused nodes (accessCount 0 and older than 30 days; capped at 20 deletions per sweep); protected: sticky nodes, types rule/lesson/dot/workflow, and the label prefixes `rule:`, `lesson:`, `dot:`, `dream-rsi:`, `fact:`, `arch:`, `knowledge:`, `decision:`, `convention:` (PROTECTED_PREFIXES)
- When graph build has silent failures (file nodes << expected), check the `@xberg-io/tree-sitter-language-pack-wasm` API first (2.2.0 — `getParser`/`availableLanguages` were **removed** in 2.0): `process()` requires a `WasmProcessConfig` instance (plain objects throw `expected instance of WasmProcessConfig`; string feature arrays fail silently), unknown languages throw `Language 'x' not found`, `manifestLanguages()` throws (download feature disabled). Working shape: `new WasmProcessConfig(lang, [WasmFeature.Structure, WasmFeature.Symbols, WasmFeature.Imports])` via `wrapWasmModule()` (`src/application/graph/extract.ts`); all 32 `WASM_LANGS` verified present in the bundle

## Critical Memory Nodes

`memory(mode="drilldown", label="<label>")` to retrieve full context:

**Project hub** — search `fact:opencode-fractal-memory-hub` FIRST: it maps the project's dynamic memory network (26 rows). Static facts live in this file; the hub indexes the in-memory children.

| Label | Type | Why |
|---|---|---|
| `rule:mandatory:memory` | rule | Memory tool rules (search→get→set chain) |
| `rule:mandatory:intent` | rule | Intent capture rules: every `intent:` line per message (≤30 words each) is recorded; missing-intent nudge at recency end |
| `rule:feature:command-compression` | rule | Compression feature details |
| `rule:feature:memory-tool-usage` | rule | Memory tool best practices + source-of-truth linking |
| `rule:feature:auto-retrieve` | rule | Auto-retrieve reranking details |
| `rule:feature:source-propagation` | rule | Source values on node creation |
| `rule:feature:tag-intersection-search` | rule | tagsFilter intersection semantics |
| `rule:feature:confidence-diminishing-returns` | rule | verifyNode 0.2/(1+vc) formula |
| `feat:injection-visibility-complete` | implementation | Markers + digest across 9 surfaces |
| `feat:injection-visibility-dashboard-persist` | implementation | Silent injections → injection_metrics |
| `feat:subagent-injection-gate` | implementation | Gate design: cached session/agent detection, fail-open, tool strip, `subagentExemptAgents` |
| `feat:intent-capture-multi-line-2026-12-25` | implementation | Multi-line `intent:` capture: `extractIntentLines`, dedupe `(message_id, raw_text)`, seed rule one line per message |
| `feat:auto-retrieve-phase4-2026-12-26` | implementation | Phase 4 ⑥⑧ wide-retrieve union + pre-gate skip rule + kRerank cap (default 20) + 500-char pre-truncation |
| `decision:intent-weight-parked-2026-12-26` | decision | Intent rank feature weight parked at 0 (2026-12-26) — 0.05 activation regressed the SWE ce gate tie; capture stays intact |
| `decision:rrf-default-flip-2026-12-26` | decision | RRF k=60 = shipped ranking default (won the RRF-vs-weighted A/B, both suites); `ranking.rrfK` 0 = linear opt-out; SWE gate rebaselined to fraction floors |
| `feat:ci-eval-workflow-2026-12-26` | implementation | CI eval workflow `.github/workflows/eval.yml` (SWE-ContextBench + LoCoMo via `bun run test:slow`; unblock the eval CI) |
| `knowledge:management-app-architecture` | knowledge | Management app structure, API, tabs |
| `implementation-plan` | howto | Graph tool implementation plan |
| `fix:structural-node-stickiness-2026-12-27` | fix | Stickiness audit: structural rule:/arch:/hub:/lesson:/dot: families exempt from TTL sweep; seed nodes seeded no-TTL; 44-node backfill |

Full release history: [CHANGELOG.md](CHANGELOG.md) — single source of truth, not duplicated here.
