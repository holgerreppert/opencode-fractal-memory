# opencode-fractal-memory — Tool Usage Guide

When and when not to reach for each agent tool. Full arg docs live in the
tools themselves (`TOOL_INSTRUCTIONS` in `src/tools/tool-instructions.ts` —
the single source of truth; this file is the decision layer).

## Golden rules

1. **Memory first, always.** Search memory *before* every edit, bash call, or
   multi-step task — a hit costs milliseconds, a wrong re-implementation costs
   minutes.
2. **Never bash + sqlite3.** All node CRUD goes through the `memory` tool
   (raw SQL bypasses compression, ranking and integrity bookkeeping).
3. **Search → get → set.** Before creating a node: search (and check the hub
   network), then position it. A node that isn't findable from the hub
   doesn't exist.
4. **Link to the source of truth.** Encode verification pointers as tags
   (`file:`, `fn:`, `commit:`, `line:`, `test:`, `cmd:`) on every stored node.
5. **Side findings ≠ current task.** Noticed an unrelated bug? Save a short
   follow-up node (`memory mode=set type=task` or `learn mode=reflect`) and
   finish your task. Dropped observations are lost forever.

## Tools — use when / DON'T use when

| Tool | Use when | DON'T use when |
|---|---|---|
| **`memory`** (`search`/`fetch`/`get`/`set`) | ANY node CRUD; first step before edits; `drilldown` after a search hit for full context | You're tempted to shell out to `sqlite3`; or you'd `set` without searching first |
| **`project_hub`** | Navigating/writing the hub tree (`network` for shape, `drilldown` to walk, `set` to add) | You don't know where a topic lives — start with hub `network`, not a flat search |
| **`learn`** | `verify`/`rate` a stored node, `reflect` to distill a lesson, `stats` for feedback | You want to create/edit nodes — that's `memory` |
| **`context`** | Before 3+ step tasks: `mode=check` first; `inject`/`recall` to load context; `compress` when >60% full | Single-file lookups (just read the file); never `compress` mid-task |
| **`archivecontext`** | Pruning the conversation at a natural break. ARCHIVE default (recoverable) | `delete=true` except for pure noise; never archive the conversation checkpoint or task-critical active context; **handle silently — no narration in replies** |
| **`expand`** | Retrieving a stashed tool output via its `[Original stashed — cat <path>]` ref | You still have the original output in context |
| **`memory_session_messages`** | Finding the biggest messages worth compressing / searching past tool outputs by content | You just need a file on disk — use `read` |
| **`journal`** | Persistent dev journal across sessions (`write`/`read`/`search`) | Anything node-shaped — that's `memory` |
| **`graph`** | Before editing a function: `relation=callers`; after a find: `callees`/`call_chain`; `dependents file=` for change impact | You already have the callers list in context; or the file is <200 lines and trivial |
| **`skeletonize`** | Structure map BEFORE reading any file >200 lines | Small files — just read them |
| **`refactor`** | Blast radius first (`mode=impact`, read-only); `apply` is dry-run by default — turn on writes only with backup + verify | Trivial one-line edits (use `edit`); never `apply` without reading the diff first |
| **`mcp_memory` / `mcp_graph`** | The MCP server's equivalents when driving via MCP | You're in the normal agent loop — prefer native tools |

## Archiving — the short version

- **How:** one `archivecontext(allFlagged:true)` call when flagged (floor
  is 500 tok — the same threshold the digest flags at, so every flagged id
  is picked up), or `messageIds=[…]` for specific ids. Originals are saved
  to `contexthistory` nodes; recover one message with
  `memory_fetch(label="contexthistory:ses_…:N", slice="m0413")`.
- **When:** natural breaks (task done, context >60%), completed
  investigations, obsolete/superseded context.
- **When NOT:** mid-task (the live tail is protected anyway — last 6
  messages, checkpoint, <5k tokens are never touched); never narrate
  rate/archive bookkeeping in your reply — it happens silently.
- **When in doubt:** archive (recoverable) — never delete.
