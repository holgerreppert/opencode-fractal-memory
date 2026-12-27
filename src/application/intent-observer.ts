import { createHash } from "node:crypto";
import type { MemoryStore } from "../storage/sqlite";
import type { SessionApi } from "../domain/ports/SessionApi";
import type { SessionMessage } from "../domain/ports/Messages";
import { classifyIntent } from "../domain/ranking/intent-dist";
import { markIntentNudgePending } from "./intent-nudge";

/**
 * Per-round intent capture, feeding the intent usefulness-vector plan
 * (P1 classifier: `ranking/intent-dist.ts`). Two sources:
 *
 * 1. `source: "agent"` — the agent-declared `intent:` lines (own words,
 *    ≤30 words each), taught by the `rule:mandatory:intent` seed rule and
 *    corrected by the one-shot missing-intent nudge (intent-nudge.ts) when
 *    skipped. High precision when present, but agent compliance is
 *    best-effort: agents (including well-behaved ones) skip the lines in
 *    some rounds.
 * 2. `source: "inferred"` — fallback when a round has no agent line: the
 *    last user message classified by the P1 heuristic classifier. The user
 *    prompt is ground truth for what the round was about, so corpus coverage
 *    no longer depends on compliance. Only recorded when the classifier
 *    finds real signal (confidence > 0) — no-signal rounds (greetings,
 *    acknowledgements) stay unrecorded to keep the corpus clean.
 *
 * V1 caught the agent line in the `text.complete` hook (deleted with the V1
 * entrypoint); the V2 re-home captures at session.execution.succeeded —
 * opencode 2.x never emits session.idle — by reading the session's messages
 * over the flat SessionApi.
 */
/**
 * Agent-declared intent line. Forgiving (2026-12-27): a line written with
 * leading indentation, a `-`/`*` bullet, or wrapping backticks still counts —
 * group 1 starts at `intent:`, so decorations never leak into the stored
 * raw text (the `(message_id, raw_text)` dedupe stays clean). The canonical,
 * guaranteed form remains column 0 on its own line (`rule:mandatory:intent`).
 */
const INTENT_LINE_RE = /^[ \t]*[-*]?[ \t]*`?intent:\s*(.+?)\s*`?\s*$/gim;
const INTENT_MAX_WORDS = 30;
/** Cap for classification input — long user messages carry injected context. */
const INFER_CLASSIFY_MAX_CHARS = 1000;
/** Newest-first scan window over the round's assistant messages. */
const SCAN_LAST_ASSISTANT = 5;

/** Extract the agent-declared intent line, capped at 30 words. */
export function extractIntentLine(text: string): string | null {
  return extractIntentLines(text)[0] ?? null;
}

/** Extract every agent-declared intent line, each capped at 30 words. */
export function extractIntentLines(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  INTENT_LINE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INTENT_LINE_RE.exec(text)) !== null) {
    if (!m[1] || m[1].trim().length === 0) continue;
    const words = m[1].trim().split(/\s+/);
    out.push(words.slice(0, INTENT_MAX_WORDS).join(" "));
  }
  return out;
}

/**
 * Capture the round's intent lines into `intent_lines` (deduped by
 * message id + raw text so repeated round-end events are idempotent;
 * one message may carry several intent lines). Prefers the
 * agent-declared `intent:` lines; falls back to inferring from the
 * last user message. Returns a short status string for the session log.
 */
export async function captureRoundIntent(
  store: MemoryStore,
  sessionId: string,
  messages: SessionMessage[],
): Promise<string> {
  const assistants = messages.filter(m => m.role === "assistant");
  const scanned = assistants.slice(-SCAN_LAST_ASSISTANT).reverse();
  const lastUser = [...messages].reverse().find(m => m.role === "user");
  const userMsgHash = lastUser?.text
    ? createHash("sha256").update(lastUser.text).digest("hex").slice(0, 16)
    : null;
  const entries: Array<{ turn: number; rawText: string; suffix: string }> = [];
  let sawAgentLine = false;
  for (const msg of scanned) {
    const intents = extractIntentLines(msg.text ?? "");
    if (intents.length === 0) continue;
    sawAgentLine = true;
    for (const intent of intents) {
      if (msg.id && (await store.hasIntentForMessage(msg.id, intent))) {
        continue;
      }
      // Persisted count (not in-memory map) keeps turn numbers stable
      // across restarts — the V1 observer's counter reset with the process.
      const turn = (await store.countIntentLines(sessionId)) + 1;
      await store.logIntentLine(sessionId, {
        turn,
        userMsgHash,
        rawText: intent,
        source: "agent",
        messageId: msg.id ? msg.id : null,
      });
      // P2 attribution: credit the nodes injected this round with the
      // classified intent (best-effort — vector writes never fail the capture).
      let suffix = "";
      try {
        const cls = classifyIntent(intent);
        const credited = await attributeInjectedNodes(store, sessionId, cls.intent);
        if (credited > 0) {
          suffix = ` (+${credited} nodes → ${cls.intent})`;
        }
      } catch {
        // attribution is best-effort
      }
      entries.push({ turn, rawText: intent, suffix });
    }
  }
  if (entries.length > 0) {
    const q = entries.map(e => `q="${e.rawText}"`).join(" ");
    const last = entries[entries.length - 1]!;
    return `intent round ${last.turn} ${q}${last.suffix}`;
  }
  if (sawAgentLine) {
    return "duplicate (message already recorded)";
  }
  // No agent line anywhere in the round — queue the one-shot corrective
  // nudge for the next system transform (feedback can only reach the NEXT
  // message; see intent-nudge.ts), then fall back to inference.
  markIntentNudgePending(sessionId);
  return inferRoundIntent(store, sessionId, messages);
}

/**
 * Fallback capture for rounds where the agent skipped the `intent:` line:
 * classify the last user message (first INFER_CLASSIFY_MAX_CHARS — long
 * messages carry injected context past the actual prompt) and record it as
 * `source: "inferred"`. Rounds with no classifier signal are skipped, so
 * trivial exchanges don't pollute the corpus. Deduped on the user message
 * id — a refired round-end event is idempotent.
 */
async function inferRoundIntent(
  store: MemoryStore,
  sessionId: string,
  messages: SessionMessage[],
): Promise<string> {
  const lastUser = [...messages].reverse().find(m => m.role === "user");
  if (!lastUser?.text) return "no intent line in round";
  const cls = classifyIntent(lastUser.text.slice(0, INFER_CLASSIFY_MAX_CHARS));
  if (cls.confidence === 0) return "no intent signal to infer";
  if (lastUser.id && (await store.hasIntentForMessage(lastUser.id))) {
    return "duplicate (message already recorded)";
  }
  const excerpt = lastUser.text.trim().split(/\s+/).slice(0, INTENT_MAX_WORDS).join(" ");
  const userMsgHash = createHash("sha256").update(lastUser.text).digest("hex").slice(0, 16);
  const turn = (await store.countIntentLines(sessionId)) + 1;
  await store.logIntentLine(sessionId, {
    turn,
    userMsgHash,
    rawText: excerpt,
    source: "inferred",
    messageId: lastUser.id ?? null,
  });
  let credited = 0;
  try {
    credited = await attributeInjectedNodes(store, sessionId, cls.intent);
  } catch {
    // attribution is best-effort
  }
  const suffix = credited > 0 ? ` (+${credited} nodes → ${cls.intent})` : "";
  return `intent round ${turn} (inferred) q="${excerpt}"${suffix}`;
}

/** P2 attribution: bump every node injected into the session this round. */
async function attributeInjectedNodes(
  store: MemoryStore,
  sessionId: string,
  intent: string,
): Promise<number> {
  const injected = await store.getInjectionNodeIds(sessionId);
  if (injected.length === 0) return 0;
  return store.bumpIntentVector(injected, intent);
}

/** Round-end entry: fetch the session's messages, then capture the intent. */
export async function captureSessionIntent(
  store: MemoryStore,
  sessionId: string,
  client: SessionApi,
): Promise<string> {
  if (!sessionId || sessionId === "unknown") return "no session id";
  try {
    const messages = await client.messages({ sessionID: sessionId });
    return await captureRoundIntent(store, sessionId, messages);
  } catch (err) {
    return `intent capture failed: ${String(err)}`;
  }
}
