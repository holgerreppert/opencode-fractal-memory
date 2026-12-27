// POLICY AUTO-ARCHIVE (P1 of the archive-noise reduction, 2026-12-17):
// deterministic round-end archiving so the agent no longer has to be walked
// through id-listing + nudge handling every few turns. Research-backed
// (proactive-context-management): auto-offload is deterministic, not judged —
// same Deep Agents pattern as allFlagged, but applied by policy at round-end
// instead of waiting for the model to call the tool.
//
// Policy (conservative by construction):
//   - only messages older than `keepRecent` positions in the view
//     (the live tail of the conversation is never touched)
//   - only messages at/above `minTokens` (the HIGH floor — small messages
//     cost more in tool/placeholder overhead than they save)
//   - never protected content (checkpoint blocks — isProtectedMessage)
//   - never already-compressed messages (compress-state skip)
//   - capped at `maxPerRun` per round, biggest token win first
//   - ARCHIVE only (never delete) via the shared archive-core
//
// Output is one digest line in the log — no user-facing narration (P5).
import type { MemoryStore } from "../../storage/sqlite";
import type { MemConfig } from "../../infrastructure/config/config";
import type { SessionApi } from "../../domain/ports/SessionApi";
import { memLog } from "../../logging";
import { getCompressState, rebuildCompressState } from "./state";
import { estimateMessageTokens, realMessageTokens, partPayloadText, type SizableMessage } from "./message-size";
import { archiveOneMessage, DEFAULT_HISTORY_TTL_DAYS, type FetchedMessage } from "./archive-core";
import { isProtectedMessage } from "./protected";

type AutoArchiveConfig = {
  minTokens: number;
  keepRecent: number;
  maxPerRun: number;
};

const DEFAULTS: AutoArchiveConfig = { minTokens: 5_000, keepRecent: 6, maxPerRun: 3 };

// One round of policy archiving. Returns a single digest string for the log
// ("auto-archive: 2 msgs, 14.2k tok" or "" when nothing qualified) — the
// caller logs it; nothing is narrated to the user.
export async function runAutoArchive(
  store: MemoryStore,
  config: MemConfig,
  sessionId: string,
  client: SessionApi | undefined,
): Promise<string> {
  const ccConfig = config.contextCompression;
  if (!ccConfig?.enabled || !client) return "";
  const policy = ccConfig.autoArchive;
  if (!policy?.enabled) return "";
  const cfg: AutoArchiveConfig = {
    minTokens: policy.minTokens ?? DEFAULTS.minTokens,
    keepRecent: policy.keepRecent ?? DEFAULTS.keepRecent,
    maxPerRun: policy.maxPerRun ?? DEFAULTS.maxPerRun,
  };

  await rebuildCompressState(store, sessionId);
  const messages = (await client.messages({ sessionID: sessionId })) as unknown as FetchedMessage[];
  if (messages.length === 0) return "";

  const state = getCompressState(sessionId);
  const skipIds = new Set(state.blocks.keys());

  // Eligible = old enough, big enough, not protected, not already compressed.
  const cutoff = Math.max(0, messages.length - Math.max(1, cfg.keepRecent));
  const candidates: Array<{ index: number; messageId: string; tokens: number; text: string }> = [];
  for (let i = 0; i < cutoff; i++) {
    const m = messages[i];
    if (!m) continue;
    const id = m.id;
    if (!id || skipIds.has(id)) continue;
    const role = m.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = m.parts?.map((p) => partPayloadText(p as Parameters<typeof partPayloadText>[0])).filter(Boolean).join(" ").trim() ?? "";
    if (!text) continue;
    // P2: protected content (checkpoint blocks) is never policy-archived.
    if (isProtectedMessage(text)) continue;
    const real = realMessageTokens(m as unknown as SizableMessage);
    const tokens = real !== null ? real : estimateMessageTokens(m as unknown as SizableMessage);
    if (tokens < cfg.minTokens) continue;
    candidates.push({ index: i, messageId: id, tokens, text });
  }
  if (candidates.length === 0) return "";

  // Biggest token win first — deterministic, no LLM judgment.
  candidates.sort((a, b) => b.tokens - a.tokens);
  const targets = candidates.slice(0, Math.max(1, cfg.maxPerRun));

  let archived = 0;
  let savedTokens = 0;
  const AUTO_DESC_CHARS = 200;
  for (const t of targets) {
    const msg = messages[t.index];
    if (!msg) continue;
    try {
      await archiveOneMessage(store, sessionId, {
        messageId: t.messageId,
        topic: "auto-archive-policy",
        description: `auto-archived (${t.tokens.toLocaleString()} tok): ${t.text.slice(0, AUTO_DESC_CHARS).replace(/\s+/g, " ").trim()}${t.text.length > AUTO_DESC_CHARS ? "…" : ""}`,
      }, msg, ccConfig?.historyTtlDays ?? DEFAULT_HISTORY_TTL_DAYS);
      archived++;
      savedTokens += t.tokens;
    } catch (err) {
      memLog("warn", "context-compress", "auto-archive: single message failed", { sessionId, messageId: t.messageId, error: String(err) });
    }
  }
  if (archived === 0) return "";
  const digest = `auto-archive: ${archived} msg, ~${savedTokens.toLocaleString()} tok (policy: ≥${cfg.minTokens.toLocaleString()} tok, older than last ${cfg.keepRecent})`;
  memLog("info", "context-compress", digest, { sessionId, trigger: "round-end" });
  return digest;
}
