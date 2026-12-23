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
 * prompt; qwen-memory test 7, 2026-12-22: parroted digest text instead of
 * answering). So the plugin gates its context injections for child sessions.
 *
 * Detection, cheapest signal first, cached per session (session metadata never
 * changes for the lifetime of a session):
 *
 * 1. `Session.Info.parentID` — set on subagent child sessions. A fork carries
 *    a `fork` marker instead, so a forked primary session is never gated.
 * 2. `Agent.Info.mode === "subagent"` — fallback when `parentID` is absent,
 *    and the only signal for an agent with `mode: "all"` launched as a child.
 *
 * Two independent decisions per session:
 *
 * - `gated` — skip context injections. TRUE for every subagent session,
 *   including exempt ones: injection content (digest markers, auto-retrieve
 *   results) is noise for a worker that retrieves on demand.
 * - `exempt` — keep the plugin's tool surface (config
 *   `subagentExemptAgents`). Only meaningful when `gated`; the tool strip is
 *   `gated && !exempt`.
 *
 * Fail-open: no `session.get` (older runtime), an unreadable session, or a
 * failed agent lookup all resolve to `{ gated: false, exempt: false }` — the
 * gate never suppresses anything for a session it cannot identify.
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
  /** Agent names that keep plugin tools in subagent sessions (config
   * `subagentExemptAgents`) — matched against `Session.Info.agent`.
   * Injections stay gated even for these agents. */
  exemptAgents?: string[] | undefined;
}

/** What the gate decided for one session. */
export interface GateDecision {
  /** Skip context injections (seed rules, auto-retrieve, digest lines). */
  gated: boolean;
  /** Keep the plugin's tools despite being gated (exempt worker). */
  exempt: boolean;
}

/** Sessions remembered before the map is dropped and refilled. */
const MAX_CACHED = 500;

const OPEN: GateDecision = { gated: false, exempt: false };

export type SubagentGate = (sessionID: string) => Promise<GateDecision>;

/**
 * Build a cached `gate(sessionID)` decision over the runtime's
 * `session.get` / `agent.get` client methods.
 */
export function createSubagentGate(deps: SubagentGateDeps): SubagentGate {
  const cache = new Map<string, GateDecision>();

  return async function gate(sessionID: string): Promise<GateDecision> {
    if (!sessionID || !deps.sessionGet) return OPEN;

    const hit = cache.get(sessionID);
    if (hit !== undefined) return hit;

    let decision = OPEN;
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

        const gated = childSession || mode === "subagent";

        // Exempt workers (config `subagentExemptAgents`, e.g. the qwen-memory
        // retriever) keep plugin tools: they ARE the retrieval path and need
        // `memory`/`project_hub` to function. Their context injections stay
        // gated — a retriever does not need auto-retrieve results or digest
        // markers in its own prompt.
        const exempt = Boolean(gated && info.agent && deps.exemptAgents?.includes(info.agent));
        if (exempt) {
          memLog("debug", "subagent-gate", "agent exempt from tool strip (injections stay gated)", {
            sessionID,
            agent: info.agent,
          });
        }
        decision = { gated, exempt };
      }
    } catch (err) {
      memLog("debug", "subagent-gate", "session lookup failed, gate open", {
        sessionID,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (cache.size >= MAX_CACHED) cache.clear();
    cache.set(sessionID, decision);
    if (decision.gated) {
      memLog("debug", "subagent-gate", "subagent session detected, context injections skipped", { sessionID });
    }
    return decision;
  };
}
