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
