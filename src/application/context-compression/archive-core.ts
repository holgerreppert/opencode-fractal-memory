// Shared archive core — the recoverable-archive half of archivecontext,
// extracted from src/tools/context-compress.ts so the round-end POLICY
// auto-archive (auto-archive.ts, P1 of the archive-noise reduction) can reuse
// the exact same history-chain + registry + compress-state writes as the
// agent-facing tool. One code path = one set of invariants (rotation,
// includeExpired lookups, UNIQUE-collision reuse, TTL revival).
import type { MemoryStore } from "../../storage/sqlite";
import { memLog } from "../../logging";
import { recordCompressBlock, nextMsgRef } from "./state";
import { realMessageTokens } from "./message-size";

export const MAX_HISTORY_NODE_CHARS = 50_000;
export const MAX_MESSAGE_TEXT_CHARS = 2_000;
// Archive lifetime fallback — production callers pass
// config.contextCompression.historyTtlDays (default 7 since 2026-12-26: the
// write-only audit showed organic fetches ≈ 0, so long retention only grew
// zombie rows). The default here guards direct/legacy call sites.
export const DEFAULT_HISTORY_TTL_DAYS = 7;

export type FetchedMessage = {
  id?: string;
  role?: string;
  agent?: string | null;
  created?: number;
  parts?: Array<{ type?: string; text?: string; name?: string; input?: unknown; isError?: boolean }>;
};

// Build a structured archive entry from a message's parts (same format as the
// compaction hook used for storedcontext captures — caps per part).
export function formatMessageEntry(msg: FetchedMessage): string {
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

export function formatArchivedSlice(entry: { msgRef: string; topic: string; description: string }, messageEntry: string): string {
  const lines = [
    `--- slice ${entry.msgRef} ---`,
    `topic: ${entry.topic}`,
    `description: ${entry.description}`,
    "",
    messageEntry,
  ];
  return lines.join("\n");
}

// Append a slice to the session's merged history chain. Returns the history
// node label the slice was written into. Rotates to a new node past the cap.
export async function appendToHistory(
  store: MemoryStore,
  sessionId: string,
  slice: { msgRef: string; topic: string; description: string; messageEntry: string },
  ttlDays: number = DEFAULT_HISTORY_TTL_DAYS,
): Promise<string> {
  const sliceText = formatArchivedSlice(slice, slice.messageEntry);
  const startIndex = await getCurrentHistoryIndex(store, sessionId);
  let index = startIndex;

  let node = await getHistoryNode(store, sessionId, index);
  if (!node) {
    node = await createHistoryNode(store, sessionId, index, ttlDays);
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
    node = await createHistoryNode(store, sessionId, index, ttlDays);
    break; // freshly created node is empty — fits by definition
  }
  if (index !== startIndex) {
    await updateRegistryIndex(store, sessionId, index);
  }
  const newContent = `${node.content ?? ""}\n\n${sliceText}`.trim();
  // ttlDays refresh: a write means this chain node is active again — revived
  // TTL-expired nodes get a fresh window (queryUpdateNode recomputes
  // expires_at from ttlDays), so freshly archived content stays retrievable
  // until the history sweep (runHistorySweep) actually deletes it.
  await store.updateNode(node.id, { content: newContent, ttlDays });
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
      metadata: { ...(registry.metadata as Record<string, unknown> | null), currentHistoryIndex: index },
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

async function createHistoryNode(store: MemoryStore, sessionId: string, index: number, ttlDays: number): Promise<{ id: string; content?: string; label?: string | null }> {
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
      ttlDays,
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
export async function appendToRegistry(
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
  entries.push(entry);
  await store.updateNode(registry.id, { content: JSON.stringify({ entries }) });
}

// The ARCHIVE branch of one archivecontext target, as a single reusable call:
// format the message → append to the history chain → register the msgRef →
// record the compress-state block (which is what makes the transform replace
// the live message with a placeholder). NEVER deletes.
// Returns the msgRef, the history label and the entry's char count.
export async function archiveOneMessage(
  store: MemoryStore,
  sessionId: string,
  target: { messageId: string; topic: string; description: string },
  msg: FetchedMessage,
  ttlDays: number = DEFAULT_HISTORY_TTL_DAYS,
): Promise<{ msgRef: string; label: string; chars: number }> {
  let messageEntry = formatMessageEntry(msg);
  if (!messageEntry) {
    // Fallback for tool-output/binary messages that have tokens but no extractable text
    const tok = (() => {
      try {
        const real = realMessageTokens(msg as Parameters<typeof realMessageTokens>[0]);
        return real !== null ? `${real.toLocaleString()} tok` : "";
      } catch { return ""; }
    })();
    messageEntry = `[${msg.role ?? "unknown"} ${msg.id ?? target.messageId} ${tok}] (no extractable text — archived by policy)`;
  }
  const msgRef = nextMsgRef(sessionId);
  const label = await appendToHistory(store, sessionId, {
    msgRef,
    topic: target.topic,
    description: target.description,
    messageEntry,
  }, ttlDays);
  await appendToRegistry(store, sessionId, {
    ref: msgRef,
    msgId: target.messageId,
    status: "archived",
    summary: target.description,
    label,
    topic: target.topic,
  });
  recordCompressBlock(sessionId, target.messageId, {
    blockId: msgRef,
    nodeId: label,
    label,
    summary: target.description,
    topic: target.topic,
    deleted: false,
  });
  return { msgRef, label, chars: messageEntry.length };
}
