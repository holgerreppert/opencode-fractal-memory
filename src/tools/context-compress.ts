import { tool } from "../tools/define-tool";
import type { MemoryStore } from "../storage/sqlite";
import type { MemConfig } from "../infrastructure/config/config";
import type { ToastService } from "../infrastructure/toast-service";
import { memLog } from "../logging";
import { wrapWithTracking } from "./shared";
import { TOOL_INSTRUCTIONS } from "./tool-instructions";
import {
  recordCompressBlock,
  nextMsgRef,
  getCompressState,
  rebuildCompressState,
  markUnknownId,
} from "../application/context-compression/state";
import {
  messageTokens,
  partPayloadText,
  type SizableMessage,
} from "../application/context-compression/message-size";
import { isProtectedMessage, isArchiveReceipt } from "../application/context-compression/protected";
import { MEDIUM_PRIORITY_TOKENS } from "../application/context-compression/thresholds";
import {
  MAX_HISTORY_NODE_CHARS,
  type FetchedMessage,
  formatMessageEntry,
  archiveOneMessage,
} from "../application/context-compression/archive-core";
import type { SessionApi } from "../plugin/session-api";

// Bug 2 (2026-12-17 report): the allFlagged floor IS the digest's flag
// threshold — one shared constant, so "one allFlagged call when flagged"
// can always satisfy a digest flag. (Was 5,000 while the digest flagged at
// 500: every call answered "no messages above the floor".)
const ALL_FLAGGED_MIN_TOKENS = MEDIUM_PRIORITY_TOKENS;
const ALL_FLAGGED_MAX = 10;
const AUTO_DESC_CHARS = 200;
// Terse receipt (Bug 6): show a few entries inline, point at the registry
// for the rest — the old receipt listed every entry with a 200-char
// description (~2,400 tok for a 24-message batch) and was immediately
// re-flagged as the largest message to compress.
const RECEIPT_ENTRIES_SHOWN = 3;

export function createContextCompressTool(store: MemoryStore, session: SessionApi, config: MemConfig, toast?: ToastService) {
  const t = tool({
    description: TOOL_INSTRUCTIONS.archivecontext.description,
    args: {
      topic: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.archivecontext.args.topic),
      content: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.archivecontext.args.content),
      messageId: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.archivecontext.args.messageId),
      messageIds: tool.schema.array(tool.schema.string()).optional().describe(TOOL_INSTRUCTIONS.archivecontext.args.messageIds),
      allFlagged: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.archivecontext.args.allFlagged),
      pause: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.archivecontext.args.pause),
      resume: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.archivecontext.args.resume),
      range: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.archivecontext.args.range),
      fromTime: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.archivecontext.args.fromTime),
      toTime: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.archivecontext.args.toTime),
      pattern: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.archivecontext.args.pattern),
      delete: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.archivecontext.args.delete),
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

      // Bug 7 (2026-12-17 report): the user said "Stop archiving!" and the
      // digest had no channel to see it — ~15 turns were consumed by archive
      // bookkeeping. A session-level pause silences the digest's flag lines
      // (the pressure dashboard stays); config contextCompression.
      // archivingPaused is the global kill-switch that also starts sessions
      // paused.
      if (args.pause && args.resume) {
        return "Error: pass pause or resume, not both.";
      }
      const pauseState = getCompressState(sessionId);
      if (args.pause) {
        pauseState.archivingPaused = true;
        return 'Archiving nudges paused for this session — the digest now shows context pressure only. Resume with archivecontext(resume:true).';
      }
      if (args.resume) {
        pauseState.archivingPaused = false;
        pauseState.nudgesSinceArchive = 0;
        pauseState.suppressedNudges = 0;
        return "Archiving nudges resumed for this session.";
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
          const text = m.parts?.map((p) => partPayloadText(p as Parameters<typeof partPayloadText>[0])).filter(Boolean).join(" ").trim() ?? "";
          if (!text) continue;
          // P2: protected content (checkpoint) is never a candidate — the
          // digest excludes it too, so the bulk call must agree with the
          // flag list it is supposed to satisfy (Bug 2 alignment).
          if (isProtectedMessage(text)) continue;
          // Bug 6: receipts are bookkeeping — never bulk-archive the receipt
          // reporting the previous archive (feedback loop).
          if (isArchiveReceipt(text)) continue;
          const tokens = messageTokens(m as unknown as SizableMessage);
          if (tokens < ALL_FLAGGED_MIN_TOKENS) continue;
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
              try { const t = messageTokens(msg as unknown as SizableMessage); return t > 0 ? `${t.toLocaleString()} tok` : ""; } catch { return ""; }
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
          // Bug 1 (2026-12-17 report): "unknown" was ambiguous and the digest
          // kept re-flagging the same unresolvable id (~15 wasted retry
          // turns). Record it so the digest stops flagging it, and say why.
          // Guard: never poison the cache when the view itself came back
          // empty (session.context failure would make EVERY id "unknown").
          if (messages.length > 0) markUnknownId(sessionId, target.messageId);
          skipped.push(`${target.messageId} (not in model view — pruned or below the compaction tail)`);
          continue;
        }
        if (state.blocks.has(target.messageId)) {
          skipped.push(`${target.messageId} (already compressed)`);
          continue;
        }

        // Entry formatting + char accounting happen here only for the
        // removedChars/summaryChars notification metrics; the actual
        // history-chain/registry/state writes live in archiveOneMessage
        // (shared with the round-end policy auto-archive).
        const entryProbe = formatMessageEntry(msg);
        removedChars += entryProbe.length;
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
          const archived = await archiveOneMessage(store, sessionId, {
            messageId: target.messageId,
            topic: target.topic ?? topic,
            description: target.description,
          }, msg);
          done.push(target.messageId);
          perMsg.push({ msgRef: archived.msgRef, nodeLabel: archived.label, description: target.description });
        }
      }

      const totalProcessed = done.length + deleted.length;
      if (totalProcessed === 0) {
        const skipNote = skipped.join(", ") || "none";
        // Bug 1: explain the all-unknown case instead of a bare id list —
        // opencode's auto-compaction drops pre-tail messages from the model
        // view, so flagged ids can become unresolvable between the nudge and
        // the call. Such ids no longer consume context: re-list the live set.
        if (skipped.length > 0 && skipped.every((s) => s.includes("not in model view"))) {
          return `No messages processed — ${skipped.length} id(s) are no longer in the model view (opencode auto-compaction drops messages before the last tail; they no longer consume context):\n${skipNote}\nRe-list live ids with memory_session_messages, then archive those.`;
        }
        return `No messages processed. Skipped: ${skipNote}.`;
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
        // Terse receipt (Bug 6, 2026-12-17 report): the raw tool return used
        // to list every entry with a 200-char description (~2,400 tok for a
        // 24-message batch) and was immediately re-flagged as the largest
        // message to compress — archiving it then produced another receipt.
        // Count + savings + a few entries + the registry pointer; the rest
        // lives in the registry (and the ▣ chat wrapper shows all entries).
        const savedTok = Math.max(1, Math.round(removedChars / 4));
        lines.push(`## Archived ${done.length} message(s) (−${savedTok.toLocaleString()} tok) → context history`);
        lines.push(`Topic: ${topic} | Registry: contexthistory:index:${sessionId}`);
        const shown = perMsg.slice(0, RECEIPT_ENTRIES_SHOWN);
        for (const p of shown) {
          lines.push(`- [${p.msgRef}] "${p.description}" → ${p.nodeLabel}`);
        }
        if (perMsg.length > shown.length) {
          lines.push(`+${perMsg.length - shown.length} more → memory(mode="fetch", label="contexthistory:index:${sessionId}")`);
        }
      }
      if (deleted.length > 0) {
        if (lines.length > 0) lines.push("");
        lines.push(`## Deleted ${deleted.length} message(s): ${deleted.join(", ")} — PERMANENTLY REMOVED, no backup, cannot be recovered.`);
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

// Re-exported for backward compatibility — the constant now lives in
// application/context-compression/archive-core.ts (shared with the round-end
// policy auto-archive).
export { MAX_HISTORY_NODE_CHARS };