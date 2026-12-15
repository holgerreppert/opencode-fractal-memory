import type { MemConfig } from "../../infrastructure/config/config";
import { memLog } from "../../logging";
import { injectionMarker, recordInjection } from "../../application/injection-visibility";
import { createSignature } from "../../application/tool-dedup";
import type { PluginHooks, PromptEvent, ToolAfterEvent } from "./types";

// Failure-loop intervention (TokenEconomizer-style): the same tool call failing
// repeatedly within a turn means the agent is stuck in a retry loop burning
// tokens. At `threshold` consecutive identical failures, append a one-line
// REDIRECT to the tool output telling the model to change approach. Never stops
// the turn — it only redirects, and at most `maxNudges` times per turn.
//
// Failure signal = `metadata.error` on the tool.after payload (same signal
// recording/compression use; opencode 2.x has no exit-code field). "Identical"
// = same tool + same canonical args (`createSignature` from tool-dedup). A
// success on the same call clears its counter (the loop is broken).

const MAX_SESSIONS_TRACKED = 100;

interface SessionGuard {
  counts: Map<string, number>;
  nudges: number;
}

export function loopGuardRedirect(count: number, tool: string): string {
  return (
    `This exact ${tool} call has failed ${count} times in a row — stop repeating it. ` +
    `Change the approach: re-read the error above, verify the path/argument, try a different tool, ` +
    `or ask the user for the missing information instead of retrying as-is.`
  );
}

export function createLoopGuardHandler(config: MemConfig): PluginHooks {
  const guardConfig = config.loopGuard;
  if (!guardConfig?.enabled) return {};

  const sessions = new Map<string, SessionGuard>();

  function sessionGuard(sessionId: string): SessionGuard {
    let guard = sessions.get(sessionId);
    if (!guard) {
      guard = { counts: new Map(), nudges: 0 };
      sessions.set(sessionId, guard);
      if (sessions.size > MAX_SESSIONS_TRACKED) {
        const oldest = sessions.keys().next().value;
        if (oldest) sessions.delete(oldest);
      }
    }
    return guard;
  }

  return {
    "tool.execute.after": async (event: ToolAfterEvent) => {
      const input = event as unknown as { tool?: string; args?: Record<string, unknown> };
      const tool = input.tool;
      if (!tool) return;
      const sessionId = event.sessionID || "default";
      const guard = sessionGuard(sessionId);
      const sig = createSignature(tool, input.args ?? {});

      if (!event.metadata?.error) {
        // Success breaks the loop for this exact call.
        if (guard.counts.delete(sig)) {
          memLog("debug", "loop-guard", "failure streak cleared by success", { tool, sessionId });
        }
        return;
      }

      const count = (guard.counts.get(sig) ?? 0) + 1;
      guard.counts.set(sig, count);
      if (count < guardConfig.threshold) return;
      if (guard.nudges >= guardConfig.maxNudges) return;

      guard.nudges++;
      const detail = `identical failure ×${count} (${tool})`;
      const marker = injectionMarker(config, "loop-guard", detail);
      const redirect = loopGuardRedirect(count, tool);
      const nudge = marker ? `${marker} ${redirect}` : redirect;

      memLog("info", "loop-guard", "redirect injected", { tool, sessionId, count, nudges: guard.nudges });
      recordInjection(config, "loop-guard", detail);

      const out = event as unknown as { output?: string };
      if (typeof out.output === "string") {
        out.output = out.output + "\n\n" + nudge;
      } else {
        out.output = nudge;
      }
    },

    // New user prompt = new turn: forget failure streaks and restore the
    // per-turn nudge budget (maxNudges is per turn, not per session).
    message: async (event: PromptEvent) => {
      const sessionId = event.sessionID || "default";
      if (sessions.delete(sessionId)) {
        memLog("debug", "loop-guard", "turn boundary — guard reset", { sessionId });
      }
    },
  };
}
