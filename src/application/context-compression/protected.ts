// P2 of the archive-noise reduction (2026-12-17): protected content must
// never be flagged or policy-archived. The conversation checkpoint is the
// canonical case — it is by design the LARGEST message in the view (a full
// serialized session summary), so token-threshold flagging always made it the
// #1 HIGH candidate while the standing rule forbids ever archiving it: every
// nudge was at least half invalid, which is what made the loop feel noisy
// and unclear.
//
// Detection is content-based (works in both the transform view, where
// messages carry parts[], and the fetched view used by the tool/policy).

// The checkpoint block marker — opencode injects it as a user message.
const CHECKPOINT_MARKERS = ["<conversation-checkpoint", "conversation-checkpoint>"];

// Standing-rule / pinned-style messages: content that must stay in the live
// view regardless of size. Extend here when a new never-archive class appears.
const PROTECTED_CONTENT_MARKERS = [...CHECKPOINT_MARKERS];

export function isProtectedMessage(text: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return PROTECTED_CONTENT_MARKERS.some((m) => lower.includes(m));
}

// Bug 6 of the 2026-12-17 report: archive receipts create the bloat they
// report — a ~2,400-tok receipt got flagged as "largest to compress" right
// after it was produced, so archiving it produced another receipt (feedback
// loop). Receipts are bookkeeping, not conversation: they still count toward
// pressure (they do occupy context) but are never flagged as candidates.
// Detection is content-based so it works in the transform view and the tool.

export function isArchiveReceipt(text: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  // Synthetic toast wrapper or an all-skip/no-op receipt — always bookkeeping.
  if (lower.includes("▣ archivecontext")) return true;
  if (lower.includes("no messages processed")) return true;
  if (lower.includes("allflagged: no messages above the")) return true;
  // Real archive receipt: header AND a context-history pointer. Assistant
  // text merely quoting "## Archived" without a pointer stays flaggable.
  const header = lower.includes("## archived ") || lower.includes("## deleted ");
  const pointer = lower.includes("contexthistory:") || lower.includes("context history");
  return header && pointer;
}
