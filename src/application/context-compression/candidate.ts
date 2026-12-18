// SHARED allFlagged candidate predicate — the alignment contract between the
// digest's flag list and archivecontext's allFlagged bulk selection
// (Bug 2 extended, 2026-12-18 loop fix).
//
// thresholds.ts aligned the FLOOR (500 = 500), but that alone was not
// enough: the two sides still ran DIFFERENT per-message filters and
// diverged in both directions of the contract:
//
//   - the digest checked protection/receipts on the FIRST text part only,
//     while the tool joined ALL parts (text, tool output/input/error, file
//     text) — a message whose `▣ archivecontext` receipt or checkpoint
//     marker lived in a tool result was skipped by the tool but FLAGGED by
//     the digest forever;
//   - the digest flagged messages with NO extractable text (tokens came
//     from other part types) that the tool skips outright (`if (!text)`);
//   - the digest measured tokens AFTER `[message id]` marker injection
//     (~8 tok higher than the tool's raw measurement), straddling the 500
//     floor for borderline messages.
//
// Any divergence = a PERMANENT flag: the digest re-nudges every turn for a
// message the bulk call can never pick up (observed 2026-12-18:
// msg_28a6a36d3001 flagged MEDIUM at 1,890 tok for turns while every
// allFlagged call answered "nothing above the floor"; same class as the
// other session's checkpoint loop).
//
// One predicate, used by BOTH sides — a flagged id is by construction
// pickable by the bulk call.
import {
  messageTokens,
  partPayloadText,
  type SizableMessage,
} from "./message-size";
import { isProtectedMessage, isArchiveReceipt } from "./protected";
import { MEDIUM_PRIORITY_TOKENS } from "./thresholds";

export type FlagCandidate = {
  id: string;
  tokens: number;
  /** Joined payload text (all parts) — the same string both sides judge. */
  text: string;
};

/**
 * Returns the message as an allFlagged/flag-list candidate, or null when it
 * must not be flagged (role, no extractable text, protected content,
 * archive receipt, below the floor).
 *
 * `msg` is structural on purpose: the transform view (TransformMessage) and
 * the fetched view (FetchedMessage) both satisfy SizableMessage.
 */
export function allFlaggedCandidate(
  msg: SizableMessage,
  minTokens: number = MEDIUM_PRIORITY_TOKENS,
): FlagCandidate | null {
  const id = msg.id;
  if (!id) return null;
  if (msg.role !== "user" && msg.role !== "assistant") return null;
  const text = (msg.parts ?? [])
    .map((p) => partPayloadText(p))
    .filter(Boolean)
    .join(" ")
    .trim();
  // No extractable payload → the tool can never archive it; flagging it
  // would re-fire the nudge forever.
  if (!text) return null;
  if (isProtectedMessage(text)) return null;
  if (isArchiveReceipt(text)) return null;
  const tokens = messageTokens(msg);
  if (tokens < minTokens) return null;
  return { id, tokens, text };
}
