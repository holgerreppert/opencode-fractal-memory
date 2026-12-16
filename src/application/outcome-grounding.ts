import type { MemoryStore } from "../storage/sqlite";
import { memLog } from "../logging";

export type TaskOutcome = "success" | "partial" | "failed";

/**
 * Infer a session-level task outcome from round-end session metrics.
 * Returns null when there is no usable signal (no tool calls recorded) —
 * a null outcome is never stamped, so absence stays absence rather than
 * becoming a guess.
 *
 * The heuristic is deliberately conservative:
 * - zero failed tool calls            → success
 * - >= 50% of tool calls failed       → failed
 * - anything in between               → partial
 */
export function inferTaskOutcome(stats: {
  totalToolCalls: number;
  failedTools: number;
} | null): TaskOutcome | null {
  if (!stats || stats.totalToolCalls <= 0) return null;
  if (stats.failedTools <= 0) return "success";
  if (stats.failedTools / stats.totalToolCalls >= 0.5) return "failed";
  return "partial";
}

/**
 * Round-end outcome grounding: infer the session's task outcome from
 * session_metrics and stamp it onto injection_metrics rows that have none
 * (manual `learn(mode=injection_feedback)` verdicts are never overwritten).
 * Returns the outcome stamped, or null when nothing was stamped.
 *
 * Feature-detected on the store so partial test mocks skip silently.
 */
export async function stampSessionOutcome(
  store: MemoryStore,
  sessionId: string,
): Promise<TaskOutcome | null> {
  try {
    if (typeof store.getSessionStats !== "function" || typeof store.stampTaskOutcome !== "function") {
      return null;
    }
    const stats = await store.getSessionStats(sessionId);
    const outcome = inferTaskOutcome(stats);
    if (!outcome) return null;
    const stamped = await store.stampTaskOutcome(sessionId, outcome);
    if (stamped > 0) {
      memLog("info", "outcome-grounding", `Stamped task_outcome=${outcome} on ${stamped} injection row(s)`, { sessionId });
    }
    return outcome;
  } catch (err) {
    memLog("warn", "outcome-grounding", `Failed to stamp task outcome: ${err}`, { sessionId });
    return null;
  }
}
