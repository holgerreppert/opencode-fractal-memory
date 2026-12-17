// Bug 4 of the 2026-12-17 report: the rate-invite line kept asking the agent
// to rate nodes it had ALREADY downvoted (15+ times in one session, invite
// unchanged). This ledger remembers per-session downvotes so the invite can
// stop suggesting entries the agent has already judged — and `rate` can
// answer "already downvoted N× this session" instead of a silent −0.5.
//
// Session-scoped and in-memory (like the injection ledger): the feedback
// loop it feeds is per-session noise suppression, not durable node state.

const MAX_SESSIONS = 32;
const MAX_ENTRIES_PER_SESSION = 200;

const downvotesBySession = new Map<string, Map<string, number>>();

function ledgerFor(sessionId: string): Map<string, number> {
  let ledger = downvotesBySession.get(sessionId);
  if (!ledger) {
    ledger = new Map();
    downvotesBySession.set(sessionId, ledger);
    if (downvotesBySession.size > MAX_SESSIONS) {
      const oldest = downvotesBySession.keys().next().value;
      if (oldest !== undefined) downvotesBySession.delete(oldest);
    }
  }
  return ledger;
}

/** Record a helpful=false vote for a node in this session (rate tool). */
export function recordRateDownvote(sessionId: string, nodeId: string): number {
  const ledger = ledgerFor(sessionId);
  const next = (ledger.get(nodeId) ?? 0) + 1;
  ledger.set(nodeId, next);
  while (ledger.size > MAX_ENTRIES_PER_SESSION) {
    const oldest = ledger.keys().next().value;
    if (oldest === undefined) break;
    ledger.delete(oldest);
  }
  return next;
}

/** How many times this node was downvoted in this session (0 = never). */
export function rateDownvoteCount(sessionId: string, nodeId: string): number {
  return downvotesBySession.get(sessionId)?.get(nodeId) ?? 0;
}

/** True once the agent has downvoted the node at least once this session —
 *  the rate-invite must stop suggesting it (Bug 4: "stop asking"). */
export function wasDownvotedThisSession(sessionId: string, nodeId: string): boolean {
  return rateDownvoteCount(sessionId, nodeId) > 0;
}
