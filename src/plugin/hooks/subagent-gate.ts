/**
 * Subagent injection gate.
 *
 * OpenCode has no native way to keep instruction sources out of a subagent's
 * prompt (agent `system` only replaces the base prompt — project instructions,
 * skills and references are always added), and subagent sessions run their own
 * model over a fresh context. Our own injections (seed rules, output-token
 * control, auto-retrieve, the context-compress digest line, injection digest)
 * land there too — on a small local model the digest marker alone derails the
 * task (lfm3:1.7b trial, 2026-12-21: fixated on the marker, never saw the
 * prompt). So the plugin gates its context injections for child sessions.
 *
 * Detection, cheapest signal first, cached per session (session metadata never
 * changes for the lifetime of a session):
 *
 * 1. `Session.Info.parentID` — set on subagent child sessions. A fork carries
 *    a `fork` marker instead, so a forked primary session is never gated.
 * 2. `Agent.Info.mode === "subagent"` — fallback when `parentID` is absent,
 *    and the only signal for an agent with `mode: "all"` launched as a child.
 *
 * Fail-open: no `session.get` (older runtime), an unreadable session, or a
 * failed agent lookup all resolve to `false` — the gate never suppresses
 * injections for a session it cannot identify.
 */

import { memLog } from "../../logging";

/** Session.Info fields this gate reads. */
interface SessionInfoLike {
  parentID?: string | undefined;
  fork?: unknown;
  agent?: string | undefined;
}

/** Agent.Info fields this gate reads. */
interface AgentInfoLike {
  mode?: string | undefined;
}

export interface SubagentGateDeps {
  sessionGet?: ((input: { sessionID: string }) => Promise<unknown>) | undefined;
  agentGet?: ((input: { agentID: string }) => Promise<unknown>) | undefined;
}

/** Sessions remembered before the map is dropped and refilled. */
const MAX_CACHED = 500;

export type SubagentGate = (sessionID: string) => Promise<boolean>;

/**
 * Build a cached `isSubagent(sessionID)` predicate over the runtime's
 * `session.get` / `agent.get` client methods.
 */
export function createSubagentGate(deps: SubagentGateDeps): SubagentGate {
  const cache = new Map<string, boolean>();

  return async function isSubagent(sessionID: string): Promise<boolean> {
    if (!sessionID || !deps.sessionGet) return false;

    const hit = cache.get(sessionID);
    if (hit !== undefined) return hit;

    let result = false;
    try {
      const info = (await deps.sessionGet({ sessionID })) as SessionInfoLike | undefined;
      if (info) {
        // A fork is a user-initiated copy of a primary session, not a subagent,
        // even when the runtime also records a parent.
        const childSession = Boolean(info.parentID) && !info.fork;

        let mode: string | undefined;
        if (info.agent && deps.agentGet) {
          try {
            const agent = (await deps.agentGet({ agentID: info.agent })) as AgentInfoLike | undefined;
            mode = agent?.mode;
          } catch {
            // Agent lookup is a nicety — the parentID signal already decided.
          }
        }

        result = childSession || mode === "subagent";
      }
    } catch (err) {
      memLog("debug", "subagent-gate", "session lookup failed, gate open", {
        sessionID,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (cache.size >= MAX_CACHED) cache.clear();
    cache.set(sessionID, result);
    if (result) {
      memLog("debug", "subagent-gate", "subagent session detected, context injections skipped", { sessionID });
    }
    return result;
  };
}
