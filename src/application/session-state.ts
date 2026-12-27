// Per-session module state teardown (audit #10: hidden mutable global state).
// Every plugin module that keeps a session-keyed Map registers a cleanup fn
// here once at module load; `forgetSession` runs them all on session.deleted
// (hooks/events.ts) so nothing leaks for the process lifetime.
// Bound/capped maps (loop-guard, rate-dedup, drilldown, …) don't need to
// register — their eviction already bounds them.

const cleanups = new Map<string, (sessionId: string) => void>();

/** Register a cleanup for session-keyed state owned by `owner` (unique key). */
export function registerSessionCleanup(owner: string, fn: (sessionId: string) => void): void {
  cleanups.set(owner, fn);
}

/** Drop all registered per-session state for one session. */
export function forgetSession(sessionId: string): void {
  for (const fn of cleanups.values()) {
    try {
      fn(sessionId);
    } catch {
      // one bad cleanup must not skip the rest
    }
  }
}
