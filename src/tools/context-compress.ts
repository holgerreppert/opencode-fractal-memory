import { tool } from "../tools/define-tool";
import type { MemoryStore } from "../storage/sqlite";
import type { MemConfig } from "../infrastructure/config/config";
import type { ToastService } from "../infrastructure/toast-service";
import { memLog } from "../logging";
import { wrapWithTracking } from "./shared";
import { recordCompressBlock, nextMsgRef, getCompressState, rebuildCompressState } from "../application/context-compression/state";
import { estimateMessageTokens, realMessageTokens, partPayloadText, type SizableMessage } from "../application/context-compression/message-size";
import type { SessionApi } from "../plugin/session-api";

const MAX_HISTORY_NODE_CHARS = 50_000;
const MAX_MESSAGE_TEXT_CHARS = 2_000;

// allFlagged floor: only messages at/above this token size are bulk-archived.
// Matches the nudge's HIGH priority tier — avoids net-loss archiving of small
// messages (tool-call overhead > tokens saved).
const ALL_FLAGGED_MIN_TOKENS = 5_000;
const ALL_FLAGGED_MAX = 10;
const AUTO_DESC_CHARS = 200;

type FetchedMessage = {
  id?: string;
  role?: string;
  agent?: string | null;
  created?: number;
  parts?: Array<{ type?: string; text?: string; name?: string; input?: unknown; isError?: boolean }>;
};

// Build a structured archive entry from a message's parts (same format as the
// compaction hook used for storedcontext captures — caps per part).
function formatMessageEntry(msg: FetchedMessage): string {
  const role = msg.role ?? "unknown";
  const agent = msg.agent ?? "";
  const time = msg.created ? new Date(msg.created).toISOString() : "";
  let textContent = "";
  if (msg.parts && Array.isArray(msg.parts)) {
    for (const part of msg.parts) {
      if (part.type === "text" && part.text) {
        textContent += part.text.slice(0, MAX_MESSAGE_TEXT_CHARS) + "\n";
      } else if (part.type === "reasoning" && part.text) {
        textContent += `[reasoning] ${part.text.slice(0, MAX_MESSAGE_TEXT_CHARS)}\n`;
      } else if (part.type === "tool_use" && part.name) {
        textContent += `[tool: ${part.name}${part.input ? ` ${JSON.stringify(part.input).slice(0, 200)}` : ""}]\n`;
      } else if (part.type === "tool_result") {
        const resultText = part.text ? part.text.slice(0, 500) : "";
        textContent += `[result: ${part.isError ? "error" : "ok"}${resultText ? " " + resultText : ""}]\n`;
      }
    }
  }
  if (!textContent.trim()) return "";
  return `[${time} ${role === "user" ? "User" : "Assistant"}${agent ? ` (${agent})` : ""}]\n${textContent.trim()}`;
}

function formatArchivedSlice(entry: { msgRef: string; topic: string; description: string }, messageEntry: string): string {
  const lines = [
    `--- slice ${entry.msgRef} ---`,
    `topic: ${entry.topic}`,
    `description: ${entry.description}`,
    "",
    messageEntry,
  ];
  return lines.join("\n");
}

export function createContextCompressTool(store: MemoryStore, session: SessionApi, config: MemConfig, toast?: ToastService) {
  const t = tool({
    description: `Compress (prune) conversation messages to free context. Two modes — choose carefully:

## ARCHIVE (default, delete=false or omitted)
Content is PERMANENTLY SAVED as a contexthistory memory node and removed from the conversation.
Recoverable later with memory(mode="fetch", label="LABEL").
Use for content that is irrelevant NOW but MIGHT be valuable in a future session:
- Large analyses, completed debugging sessions, research results
- Decisions that might be revisited, code reviews, exploration notes
Rule of thumb: "Could I need this in 10 sessions?" → archive.

## DELETE (delete=true)
Content is PERMANENTLY REMOVED with NO backup. It cannot be recovered.
Use ONLY for content that is pure noise — things no one will ever need again:
- Empty tool outputs, redundant file listings (ls, find, glob results)
- Duplicate error messages, debugging breadcrumbs that served their purpose
- Truncated/corrupt content, irrelevant digressions, stale context
Rule of thumb: "Is this pure noise?" → delete. When in doubt, ARCHIVE.

DO NOT use delete for: analyses, decisions, code context, file contents, conversation turns, or anything with potential future value.

Args:
  topic: short label for this compression batch, e.g. debugging-graph-hook (optional — derived if omitted)
  IMPORTANT: topic alone selects nothing — you must ALSO pass one of: messageId/messageIds, content, range, fromTime/toTime/pattern, or allFlagged:true. If unsure which messages to pick, just call with allFlagged:true (archives the largest flagged messages; falls back to an explanatory no-op if none cross the floor).
  messageId/messageIds: archive specific messages by their raw ids (the ids shown in the nudge/markers). Already-archived ids are skipped, not an error.
  content: JSON-encoded array of messages to compress, each with these fields:
    messageId: the raw message id (the marker shown on the message)
    topic: per-message sub-topic
    description: SMALL (1-3 lines) description of the message content — shown in the compressed placeholder and stored as the archive summary
  range: inclusive msgId range, e.g. "msg_abc:msg_def" or "msg_abc-msg_def" — archives every message between the two ids in view order (inclusive), inclusive bounds. Combine with fromTime/toTime/pattern to narrow.
  fromTime/toTime: ISO timestamp bounds (inclusive)
  pattern: substring filter (applied after range/time)
  delete: boolean — when true, messages are PERMANENTLY DELETED (no backup, no node created). When false (default), messages are ARCHIVED (saved to a memory node, recoverable later).

Note on message ids: ids from compacted/older messages may no longer exist ("unknown") — prefer allFlagged or range over hand-picked ids from old nudge markers.

The plugin either replaces archived messages with a compact placeholder linking to the saved node, or permanently removes deleted messages.`,
    args: {
      topic: tool.schema.string().optional().describe("Short label for this compression batch. Optional — derived from content/range if omitted. Alone it selects nothing: also pass content, range/pattern/fromTime/toTime, or allFlagged:true"),
      content: tool.schema.string().optional().describe("JSON-encoded array of messages to compress, each with messageId, topic, description"),
      messageId: tool.schema.string().optional().describe("Archive a single message by id (shorthand — same ids the nudge/markers show, e.g. \"msg_abc123\"). Already-archived ids are skipped, not an error."),
      messageIds: tool.schema.array(tool.schema.string()).optional().describe("Archive several messages by id in one call. Already-archived ids are skipped, not an error."),
      allFlagged: tool.schema.boolean().optional().describe("Archive every nudge-flagged HIGH-priority message (>= 5000 tokens, max 10) in one call. Auto-generates topic/description from content. Overrides content. NOTE: allFlagged always ARCHIVES (never deletes) — bulk safety."),
      range: tool.schema.string().optional().describe("Inclusive msgId range, e.g. \"msg_abc:msg_def\" or \"msg_abc-msg_def\" — archives every message between the two ids in view order (inclusive). Auto-generates description from content. Use to archive a contiguous block without listing each id."),
      fromTime: tool.schema.string().optional().describe("ISO timestamp lower bound (inclusive) — only messages at/after this time are considered."),
      toTime: tool.schema.string().optional().describe("ISO timestamp upper bound (inclusive) — only messages at/before this time are considered."),
      pattern: tool.schema.string().optional().describe("Substring filter — only messages whose text contain this string are archived (combines with range/time)."),
      delete: tool.schema.boolean().optional().describe("PERMANENTLY DELETE messages with NO backup. Content is gone forever. Use ONLY for pure noise (empty tool outputs, redundant listings, duplicate errors). When false (default), content is ARCHIVED to a memory node and recoverable. DO NOT delete analyses, decisions, code context, or anything with potential future value."),
    },
    async execute(args, toolCtx) {
      const ccConfig = config.contextCompression;
      if (!ccConfig?.enabled) {
        return "contextCompression is disabled in config.";
      }
      const sessionId = toolCtx.sessionID;
      if (!sessionId) {
        return "No session ID available — run within a session.";
      }

      await rebuildCompressState(store, sessionId);

      const messages = (await session.messages({ sessionID: sessionId })) as unknown as FetchedMessage[];

      const byId = new Map<string, FetchedMessage>();
      for (const m of messages) {
        if (m.id) byId.set(m.id, m);
      }

      const state = getCompressState(sessionId);
      const skipIds = new Set(state.blocks.keys());

      // allFlagged: deterministic bulk-archive of the largest messages, sorted
      // biggest-first, capped. No LLM judgment — Deep Agents pattern (research:
      // proactive-context-management): auto-offload is deterministic, not judged.
      let targets: Array<{ messageId: string; topic?: string; description: string }>;
      // True when no selector was given and we fell back to allFlagged —
      // such calls always ARCHIVE (delete=true alone never deletes).
      let topicOnlyFallback = false;
      if (args.allFlagged || (!args.content && !args.range && !args.fromTime && !args.toTime && !args.pattern && !args.messageId && !args.messageIds)) {
        // Forgiving: topic-only calls are the #1 agent mistake (35 hard
        // errors) — the agent picked a topic but no selector. Fall back to
        // the allFlagged bulk archive instead of erroring out.
        topicOnlyFallback = !args.allFlagged;
        const flagged: Array<{ messageId: string; description: string; tokens: number }> = [];
        for (const m of messages) {
          const id = m.id;
          if (!id || skipIds.has(id)) continue;
          const role = m.role;
          if (role !== "user" && role !== "assistant") continue;
          const real = realMessageTokens(m as unknown as SizableMessage);
          const tokens = real !== null ? real : estimateMessageTokens(m as unknown as SizableMessage);
          if (tokens < ALL_FLAGGED_MIN_TOKENS) continue;
          const text = m.parts?.map((p) => partPayloadText(p as Parameters<typeof partPayloadText>[0])).filter(Boolean).join(" ").trim() ?? "";
          if (!text) continue;
          flagged.push({
            messageId: id,
            tokens,
            description: `auto-flagged (${tokens.toLocaleString()} tok): ${text.slice(0, AUTO_DESC_CHARS)}`,
          });
        }
        flagged.sort((a, b) => b.tokens - a.tokens);
        targets = flagged.slice(0, ALL_FLAGGED_MAX).map((f) => ({
          messageId: f.messageId,
          topic: args.topic ?? "auto-flagged-bulk-archive",
          description: f.description,
        }));
        if (targets.length === 0) {
          return `allFlagged: no messages above the ${ALL_FLAGGED_MIN_TOKENS.toLocaleString()}-token floor (already-compressed excluded). Nothing to archive. To archive smaller messages, pass content (JSON array) or range/pattern/fromTime/toTime.`;
        }
      } else if (args.range || args.fromTime || args.toTime || args.pattern) {
        // Range / time / pattern mode: deterministic expansion, auto-descriptions
        let candidateIds: string[] = [];

        if (args.range) {
          const raw = args.range.trim();
          // Support "A:B", "A-B", "A..B" (colon/dash/dotdot)
          let sep = raw.includes(":") ? ":" : raw.includes("..") ? ".." : "-";
          const parts = raw.split(sep);
          if (parts.length !== 2 || !parts[0] || !parts[1]) {
            return `Error: range must be "START:END" (inclusive), e.g. "msg_abc:msg_def". Got "${args.range}".`;
          }
          const a = parts[0].trim();
          const b = parts[1].trim();
          // Resolve indices in view order (messages array order = chronological view)
          const idxOf = (needle: string): number => {
            const exact = messages.findIndex((m) => m.id === needle);
            if (exact !== -1) return exact;
            // prefix match (nudge shows full id but allow short prefix)
            const pref = messages.findIndex((m) => (m.id ?? "").startsWith(needle) || needle.startsWith(m.id ?? "___"));
            return pref;
          };
          const ia = idxOf(a);
          const ib = idxOf(b);
          if (ia === -1) return `Error: range start "${a}" not found in current view.`;
          if (ib === -1) return `Error: range end "${b}" not found in current view.`;
          if (ib < ia) return `Error: range is reversed — "${a}" appears after "${b}" in view order. Use "START:END" in view order.`;
          candidateIds = messages.slice(ia, ib + 1).map((m) => m.id).filter((x): x is string => Boolean(x));
        } else {
          candidateIds = messages.map((m) => m.id).filter((x): x is string => Boolean(x));
        }

        // Time bounds (inclusive)
        const fromMs = args.fromTime ? Date.parse(args.fromTime) : NaN;
        const toMs = args.toTime ? Date.parse(args.toTime) : NaN;
        if (args.fromTime && Number.isNaN(fromMs)) return `Error: fromTime is not a valid ISO timestamp: "${args.fromTime}".`;
        if (args.toTime && Number.isNaN(toMs)) return `Error: toTime is not a valid ISO timestamp: "${args.toTime}".`;

        const pattern = args.pattern ?? null;

        targets = [];
        for (const id of candidateIds) {
          if (skipIds.has(id)) continue;
          const msg = byId.get(id);
          if (!msg) continue;
          const role = msg.role;
          if (role !== "user" && role !== "assistant") continue;
          // time filter
          if (!Number.isNaN(fromMs) || !Number.isNaN(toMs)) {
            const t = msg.created;
            const ms = typeof t === "number" ? t : typeof t === "string" ? Date.parse(t) : NaN;
            if (!Number.isNaN(fromMs) && (Number.isNaN(ms) || ms < fromMs)) continue;
            if (!Number.isNaN(toMs) && (Number.isNaN(ms) || ms > toMs)) continue;
          }
          // pattern filter
          const textForFilter = msg.parts?.map((p) => partPayloadText(p as Parameters<typeof partPayloadText>[0])).filter(Boolean).join(" ").trim() ?? "";
          if (pattern && !textForFilter.includes(pattern)) continue;
          const descText = textForFilter || (() => {
            const tok = (() => {
              try { const r = realMessageTokens(msg as unknown as SizableMessage); return r !== null ? `${r.toLocaleString()} tok` : ""; } catch { return ""; }
            })();
            return tok ? `(${tok} ${role})` : `(${role} message)`;
          })();
          targets.push({
            messageId: id,
            topic: args.topic ?? "range-archive",
            description: `range (${descText.slice(0, AUTO_DESC_CHARS).replace(/\s+/g, " ").trim()}${descText.length > AUTO_DESC_CHARS ? "…" : ""})`,
          });
        }

        if (targets.length === 0) {
          return `range: no messages matched (range=${args.range ?? "-"} pattern=${pattern ?? "-"} fromTime=${args.fromTime ?? "-"} toTime=${args.toTime ?? "-"}). Nothing to archive.`;
        }
      } else if (!args.content && (args.messageId || args.messageIds)) {
        // Forgiving: messageId/messageIds shorthand — the nudge text has
        // long told the agent to pass "messageId args" that never existed
        // in the schema (caused a retry loop of validation errors). Make
        // the advertised call real: resolve ids directly to targets.
        const ids = [...(args.messageId ? [args.messageId] : []), ...(args.messageIds ?? [])];
        targets = [];
        for (const raw of ids) {
          const id = raw.trim();
          if (!id) continue;
          const msg = byId.get(id);
          const text = msg?.parts?.map((p) => partPayloadText(p as Parameters<typeof partPayloadText>[0])).filter(Boolean).join(" ").trim() ?? "";
          targets.push({
            messageId: id,
            description: text
              ? `direct: ${text.slice(0, AUTO_DESC_CHARS).replace(/\s+/g, " ").trim()}${text.length > AUTO_DESC_CHARS ? "…" : ""}`
              : `direct (${id})`,
          });
        }
        if (targets.length === 0) return "Error: messageId/messageIds must contain at least one non-empty message id.";
      } else {
        if (!args.content) return "Error: provide content (JSON array), messageId/messageIds, or range/pattern/fromTime/toTime, or allFlagged:true.";
        try {
          targets = JSON.parse(args.content) as Array<{ messageId: string; topic?: string; description: string }>;
        } catch {
          return "Error: content must be a JSON-encoded array of {messageId, topic, description} objects.";
        }
        if (!Array.isArray(targets)) {
          return "Error: content must be a JSON-encoded array.";
        }
      }
      // Forgiving: topic is now optional in the schema — derive a usable
      // label so downstream history/registry/toast code always gets a string.
      const topic =
        args.topic ??
        targets.find((t) => t.topic)?.topic ??
        (args.content ? "content-archive" : "context-archive");
      const done: string[] = [];
      const deleted: string[] = [];
      const skipped: string[] = [];
      const perMsg: Array<{ msgRef: string; nodeLabel: string; description: string }> = [];
      let removedChars = 0;
      let summaryChars = 0;
      const isDeleteMode = args.delete === true && !args.allFlagged && !topicOnlyFallback;

      for (const target of targets) {
        const msg = byId.get(target.messageId);
        if (!msg) {
          skipped.push(`${target.messageId} (unknown)`);
          continue;
        }
        if (state.blocks.has(target.messageId)) {
          skipped.push(`${target.messageId} (already compressed)`);
          continue;
        }

        let messageEntry = formatMessageEntry(msg);
        if (!messageEntry) {
          // Fallback for tool-output/binary messages that have tokens but no extractable text
          const tok = (() => { try { const r = realMessageTokens(msg as unknown as SizableMessage); return r !== null ? `${r.toLocaleString()} tok` : ""; } catch { return ""; } })();
          messageEntry = `[${msg.role ?? "unknown"} ${msg.id ?? target.messageId} ${tok}] (no extractable text — archived by range)`;
        }
        removedChars += messageEntry.length;
        summaryChars += (target.description ?? "").length;

        if (isDeleteMode) {
          // DELETE: permanently remove — no history node, no registry entry.
          // The message vanishes from the conversation with no backup.
          const msgRef = nextMsgRef(sessionId);
          recordCompressBlock(sessionId, target.messageId, {
            blockId: msgRef,
            nodeId: "",
            label: "",
            summary: target.description,
            topic: target.topic ?? topic,
            deleted: true,
          });
          deleted.push(target.messageId);
        } else {
          // ARCHIVE: save to history node + registry, recoverable later.
          const msgRef = nextMsgRef(sessionId);
          const historyLabel = await appendToHistory(store, sessionId, {
            msgRef,
            topic: target.topic ?? topic,
            description: target.description,
            messageEntry,
          });
          await appendToRegistry(store, sessionId, {
            ref: msgRef,
            msgId: target.messageId,
            status: "archived",
            summary: target.description,
            label: historyLabel,
            topic: target.topic ?? topic,
          });

          recordCompressBlock(sessionId, target.messageId, {
            blockId: msgRef,
            nodeId: historyLabel,
            label: historyLabel,
            summary: target.description,
            topic: target.topic ?? topic,
            deleted: false,
          });
          done.push(target.messageId);
          perMsg.push({ msgRef, nodeLabel: historyLabel, description: target.description });
        }
      }

      const totalProcessed = done.length + deleted.length;
      if (totalProcessed === 0) {
        return `No messages processed. Skipped: ${skipped.join(", ") || "none"}.`;
      }

      if (toast?.isEnabled && (done.length > 0 || deleted.length > 0)) {
        const registryLabel = `contexthistory:index:${sessionId}`;
        try {
          const agent = (toolCtx as { agent?: string }).agent;
          const notif: {
            sessionId: string;
            messageCount: number;
            topic: string;
            registryLabel: string;
            agent?: string;
            entries: Array<{ msgRef: string; nodeLabel: string; description: string }>;
            removedChars: number;
            summaryChars: number;
            totalMessages: number;
            deletedCount?: number;
          } = {
            sessionId,
            messageCount: done.length,
            topic,
            registryLabel,
            entries: perMsg,
            removedChars,
            summaryChars,
            totalMessages: messages.length,
          };
          if (deleted.length > 0) notif.deletedCount = deleted.length;
          if (agent) notif.agent = agent;
          await toast.notifyCompression(notif);
          memLog("debug", "context-compress", "Compression notification sent", { archived: done.length, deleted: deleted.length, sessionId, mode: toast.mode });
        } catch (err) {
          memLog("warn", "context-compress", "Compression notification failed", { error: String(err) });
        }
      }

      const lines: string[] = [];
      if (done.length > 0) {
        lines.push(`## Archived ${done.length} message(s) to context history`);
        lines.push(`Topic: ${topic}`);
        lines.push("");
        lines.push("Pruned messages will be replaced by compact placeholders with [message <id>] refs.");
        lines.push("Full originals are archived and retrievable via memory(mode=\"fetch\", label=...) or the registry:");
        lines.push(`- Registry: contexthistory:index:${sessionId}`);
        for (const p of perMsg) {
          lines.push(`- [${p.msgRef}] "${p.description}" → ${p.nodeLabel}`);
        }
        lines.push("");
        lines.push(`Use memory(mode="fetch", label="contexthistory:index:${sessionId}") to list all archived messages for this session.`);
      }
      if (deleted.length > 0) {
        if (lines.length > 0) lines.push("");
        lines.push(`## Deleted ${deleted.length} message(s) permanently (no backup)`);
        lines.push(`Topic: ${topic}`);
        lines.push("");
        lines.push("These messages have been PERMANENTLY REMOVED and cannot be recovered.");
        lines.push(`Deleted message IDs: ${deleted.join(", ")}`);
      }
      if (skipped.length > 0) {
        lines.push("");
        lines.push(`Skipped: ${skipped.join(", ")}`);
      }
      return lines.join("\n");
    },
  });
  // Track usage like every other tool — archivecontext previously bypassed
  // wrapWithTracking, so its ~40% no-op/error rate was invisible in
  // context(mode="tool_stats") and memory_usage_log.
  return wrapWithTracking(t, store, "archivecontext");
}

// Append a slice to the session's merged history chain. Returns the history
// node label the slice was written into. Rotates to a new node past the cap.
async function appendToHistory(
  store: MemoryStore,
  sessionId: string,
  slice: { msgRef: string; topic: string; description: string; messageEntry: string },
): Promise<string> {
  const sliceText = formatArchivedSlice(slice, slice.messageEntry);
  const startIndex = await getCurrentHistoryIndex(store, sessionId);
  let index = startIndex;

  let node = await getHistoryNode(store, sessionId, index);
  if (!node) {
    node = await createHistoryNode(store, sessionId, index);
  }
  // Rotate forward while the current node can't fit the slice. Existing nodes
  // at higher indices are REUSED (get-or-create), never blindly re-INSERTed —
  // a blind INSERT hit the (scope,label) UNIQUE index whenever the registry
  // pointer was stale or the node had TTL-expired (expired rows still own the
  // unique slot; the expired-filtered lookup just can't see them), crashing
  // every archivecontext call for the rest of the session.
  while ((node.content?.length ?? 0) + sliceText.length > MAX_HISTORY_NODE_CHARS) {
    index += 1;
    const existing = await getHistoryNode(store, sessionId, index);
    if (existing) {
      node = existing;
      continue; // re-check capacity on the reused node
    }
    node = await createHistoryNode(store, sessionId, index);
    break; // freshly created node is empty — fits by definition
  }
  if (index !== startIndex) {
    await updateRegistryIndex(store, sessionId, index);
  }
  const newContent = `${node.content ?? ""}\n\n${sliceText}`.trim();
  // ttlDays refresh: a write means this chain node is active again — revived
  // TTL-expired nodes get a fresh 30-day window (queryUpdateNode recomputes
  // expires_at from ttlDays), so freshly archived content stays retrievable.
  await store.updateNode(node.id, { content: newContent, ttlDays: 30 });
  return node.label ?? `contexthistory:${sessionId}:${node.id.slice(0, 8)}`;
}

async function getCurrentHistoryIndex(store: MemoryStore, sessionId: string): Promise<number> {
  try {
    // includeExpired: structural chain read — TTL expiry must not make us
    // lose track of where the chain is (see getHistoryNode for the crash).
    const registry = await store.getNodeByLabel("project", `contexthistory:index:${sessionId}`, true);
    const meta = registry?.metadata as Record<string, unknown> | null;
    const idx = meta?.currentHistoryIndex;
    return typeof idx === "number" ? idx : 0;
  } catch {
    return 0;
  }
}

async function updateRegistryIndex(store: MemoryStore, sessionId: string, index: number): Promise<void> {
  try {
    const registry = await store.getNodeByLabel("project", `contexthistory:index:${sessionId}`, true);
    if (!registry) return;
    await store.updateNode(registry.id, {
      metadata: { ...((registry.metadata as Record<string, unknown>) ?? {}), currentHistoryIndex: index },
    });
  } catch { /* best-effort */ }
}

async function getHistoryNode(store: MemoryStore, sessionId: string, index: number): Promise<{ id: string; content?: string; label?: string | null } | null> {
  try {
    // includeExpired: contexthistory nodes carry a 30-day TTL, but they are
    // STRUCTURAL chain state — an expired node still owns its (scope,label)
    // UNIQUE slot, so the archive path must find and reuse it. Missing it and
    // re-creating the label throws "UNIQUE constraint failed" and breaks every
    // archivecontext call for the session.
    return await store.getNodeByLabel("project", `contexthistory:${sessionId}:${index}`, true);
  } catch {
    return null;
  }
}

async function createHistoryNode(store: MemoryStore, sessionId: string, index: number): Promise<{ id: string; content?: string; label?: string | null }> {
  const label = `contexthistory:${sessionId}:${index}`;
  try {
    const node = await store.createNode({
      scope: "project",
      label,
      content: "",
      type: "contexthistory",
      level: 0,
      parentIds: null,
      embedding: null,
      embeddingSegments: null,
      importance: 0.5,
      usefulnessScore: 0.1,
      source: "auto_extract",
      sticky: true,
      ttlDays: 30,
      tags: ["contexthistory", `sess:${sessionId}`],
      metadata: { sessionId, historyIndex: index, kind: "context-history" },
      summary: `Archived context history for session ${sessionId} (part ${index})`,
    });
    memLog("debug", "context-compress", "Created history node", { label, sessionId });
    return node;
  } catch (err) {
    // Defensive: the label already exists (TTL-expired node, or a concurrent
    // create). Reuse it instead of surfacing the UNIQUE constraint error.
    const existing = await getHistoryNode(store, sessionId, index);
    if (existing) return existing;
    throw err;
  }
}

// Registry node: contexthistory:index:<sessionId> — the session's msgRef
// address book. Entries: msgRef -> { status, summary, label, topic }.
async function appendToRegistry(
  store: MemoryStore,
  sessionId: string,
  entry: { ref: string; msgId: string; status: string; summary: string; label: string; topic: string },
): Promise<void> {
  const registryLabel = `contexthistory:index:${sessionId}`;
  let registry: { id: string; content?: string | null; metadata?: Record<string, unknown> | null } | null = null;
  try {
    // includeExpired: the registry is structural chain state (msgRef address
    // book) — never lose track of it to TTL filtering.
    registry = await store.getNodeByLabel("project", registryLabel, true);
  } catch { /* create below */ }

  if (!registry) {
    try {
      await store.createNode({
        scope: "project",
        label: registryLabel,
        content: JSON.stringify({ entries: [entry] }),
        type: "contexthistory",
        level: 0,
        parentIds: null,
        embedding: null,
        embeddingSegments: null,
        importance: 0.5,
        usefulnessScore: 0.1,
        source: "auto_extract",
        sticky: true,
        tags: ["contexthistory", "index", `sess:${sessionId}`],
        metadata: { sessionId, currentHistoryIndex: 0, kind: "context-history-index" },
        summary: `Compressed-context registry for session ${sessionId} — msgRef → archived message index`,
      });
      memLog("debug", "context-compress", "Created registry node", { sessionId });
      return;
    } catch (err) {
      // Defensive: label already exists (expired node now visible via
      // includeExpired, or a concurrent create). Reuse it — fall through to
      // the append path instead of surfacing the UNIQUE error.
      registry = await store.getNodeByLabel("project", registryLabel, true).catch(() => null);
      if (!registry) throw err;
      memLog("warn", "context-compress", "Registry create collided — reused existing node", { sessionId });
    }
  }

  let entries: Array<Record<string, unknown>> = [];
  try {
    const parsed = JSON.parse(registry.content ?? "{}") as { entries?: Array<Record<string, unknown>> };
    entries = parsed.entries ?? [];
  } catch { entries = []; }
  entries.push({ ...entry });
  await store.updateNode(registry.id, { content: JSON.stringify({ entries }) });
}

export { MAX_HISTORY_NODE_CHARS };