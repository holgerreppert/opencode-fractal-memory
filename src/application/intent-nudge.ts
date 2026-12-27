/**
 * One-shot "you skipped the `intent:` line" nudge.
 *
 * The round-end capture (intent-observer.ts) runs AFTER the agent stopped
 * writing, so feedback can only correct the NEXT message: when a round
 * carries no agent-declared `intent:` line, the capture marks the session
 * here, and the next system transform (seed-rules.ts) consumes the mark and
 * pushes a mandatory reminder at the recency end. In-memory on purpose —
 * transient feedback, one shot per miss, no DB row; a nudge lost to a
 * restart costs nothing.
 */
const pending = new Set<string>();

/** Queue the nudge for `sessionId` — called when a round had no agent intent line. */
export function markIntentNudgePending(sessionId: string): void {
  pending.add(sessionId);
}

/**
 * Consume the queued nudge — returns true exactly once per mark (the first
 * system transform after a miss), false when nothing is queued.
 */
export function consumeIntentNudge(sessionId: string): boolean {
  return pending.delete(sessionId);
}

/** Drop any queued nudge (session deleted — never fire into a dead session). */
export function clearIntentNudge(sessionId: string): void {
  pending.delete(sessionId);
}
