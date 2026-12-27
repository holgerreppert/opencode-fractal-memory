import type { MemoryStore } from "../../storage/sqlite";
import type { MemConfig } from "../../infrastructure/config/config";
import { injectionMarker, recordInjection } from "../../application/injection-visibility";
import { memLog } from "../../logging";
import type { MessagesEvent, PluginHooks } from "./types";
import { getCompressState, rebuildCompressState, markDeadCompressEntries, isUnknownId } from "../../application/context-compression/state";
import { messageTokens, estimateMessageTokens, realMessageTokens, type SizableMessage } from "../../application/context-compression/message-size";
import { allFlaggedCandidate } from "../../application/context-compression/candidate";
import { HIGH_PRIORITY_TOKENS, MEDIUM_PRIORITY_TOKENS, NUDGE_MAX_CONSECUTIVE } from "../../application/context-compression/thresholds";
import { CONTEXT_LIMIT } from "../../context-limit";

type TransformMessage = {
  id?: string;
  role?: string;
  type?: string;
  tokens?: number;
  metadata?: Record<string, unknown>;
  parts: Array<{ type?: string; text?: string; state?: { output?: unknown; input?: unknown; error?: unknown }; source?: { text?: { value?: unknown } }; [key: string]: unknown }>;
};

// Detect a compaction marker in the message array and derive a stable key for
// dedup (the marker PERSISTS in the view after opencode compacts, so we must
// only reset once per compaction event, not once per request).
function compactionKeyOf(messages: TransformMessage[]): string | null {
  for (const msg of messages) {
    if (msg.type === "compaction" || msg.type === "session.compacted") {
      return msg.id ?? `type:${msg.type}`;
    }
    // opencode marks compaction as a PART type ({"type":"compaction","tail_start_id":...}),
    // not info.type — info spreads row.data which has no `type` field for compaction messages.
    const part = msg.parts?.find((p) => p.type === "compaction");
    if (part) {
      return typeof part.tail_start_id === "string" ? `tail:${part.tail_start_id}` : "compaction-part";
    }
  }
  return null;
}

// Inject [message <id>] markers into user/assistant text so the model knows
// the target IDs for compress. Markers are tiny and only added
// to messages that are NOT already compressed.
function injectMessageMarkers(messages: TransformMessage[], compressed: Set<string>): void {
  for (const msg of messages) {
    const id = msg.id;
    if (!id || compressed.has(id)) continue;
    const role = msg.role;
    if (role !== "user" && role !== "assistant") continue;
    const textPart = msg.parts?.find((p) => p.type === "text");
    if (!textPart || typeof textPart.text !== "string") continue;
    if (textPart.text.startsWith("[message ")) continue;
    textPart.text = `[message ${id}] ${textPart.text}`;
  }
}

// Replace compressed messages with the synthetic placeholder referencing the
// saved node. Deleted entries (deleted:true) are removed entirely — no
// placeholder, no backup. Archived entries get a placeholder with a fetch link.
function replaceCompressedMessages(
  messages: TransformMessage[],
  sessionId: string,
  config: MemConfig,
): TransformMessage[] {
  const state = getCompressState(sessionId);
  if (state.blocks.size === 0) return messages;

  const out: TransformMessage[] = [];
  let replaced = 0;
  let deleted = 0;
  for (const msg of messages) {
    const entry = state.blocks.get(msg.id ?? "");
    if (!entry) {
      out.push(msg);
      continue;
    }
    if (entry.deleted) {
      // DELETE: permanently remove — no placeholder, no trace.
      deleted++;
      continue;
    }
    // ARCHIVE: replace with synthetic placeholder linking to the saved node.
    // P3 (ARC-style citation): the placeholder carries BOTH the direct label
    // AND the registry index — if opencode compaction summarizes this text
    // away, the registry address is re-derived from the DB every turn (see
    // readRegistryCount), so the pointer can never be permanently lost.
    const marker = injectionMarker(config, "context-compress", "compressed " + entry.blockId);
    const synthetic = {
      role: "user", id: msg.id,
      parts: [{
        type: "text" as const,
        text: `${marker}[Compressed conversation section]
${entry.topic}: ${entry.summary}

[${entry.blockId}] "${entry.summary}" — full content saved as ${entry.label} — memory(mode="fetch", label="${entry.label}")
[registry] all archived messages for this session: memory(mode="fetch", label="contexthistory:index:${sessionId}")
${injectionMarker(config, "context-compress", `archived as ${entry.label} (msg ${entry.blockId})`)}`,
      }],
    };
    out.push(synthetic as TransformMessage);
    replaced++;
  }
  if (replaced > 0 || deleted > 0) {
    memLog("debug", "context-compress", "Pruned messages replaced in transform", { sessionId, replaced, deleted });
  }
  // Visibility: synthetic placeholders ARE injections (they add messages to
  // the model's view) — record them so the per-turn digest sees them too.
  if (replaced > 0) {
    recordInjection(config, "context-compress", `pruned ${replaced} message${replaced === 1 ? "" : "s"} into archive placeholders`);
  }
  return out;
}

// Durable registry citation (P3, ARC-style): read the session's archive
// address book straight from the DB. Unlike the in-memory compress state
// (cleared + rebuilt-without-dead-entries on compaction), the registry node
// survives compaction — so the nudge can ALWAYS re-state where archived
// content lives, even right after opencode summarized the pointers away.
// Returns { count, label } or null when no registry exists yet.
async function readRegistryCitation(
  store: MemoryStore,
  sessionId: string,
): Promise<{ count: number; label: string } | null> {
  try {
    const label = `contexthistory:index:${sessionId}`;
    const registry = await store.getNodeByLabel("project", label, true);
    if (!registry?.content) return null;
    const parsed = JSON.parse(registry.content) as { entries?: Array<{ status?: string }> };
    const entries = parsed.entries ?? [];
    const count = entries.filter((e) => e.status === "archived" || e.status === "compacted").length;
    if (count <= 0) return null;
    return { count, label };
  } catch {
    return null;
  }
}

// DCP-style priority nudges: list high/medium-priority messages with their
// [message <id>] markers so the model knows what to compress next. Deduped
// per turn — only nudges when at least one message crosses a threshold.
// At high context pressure (pct >= config threshold), appends a directive
// anchor telling the model to proactively archive messages irrelevant to the
// current task (not just the biggest ones).
// Proprioception dashboard + DCP-style priority nudges. Research-validated
// design (research:proactive-context-management):
//   - VISTA: models are proprioceptively blind — an ALWAYS-ON compact context
//     line every turn drives self-regulation by itself.
//   - Focus: imperative "archive now" phrasing at high pressure is validated
//     (aggressive prompting → 22.7% token reduction at identical accuracy).
// Deduped per turn — identical lines are not re-injected.
function buildNudgeLine(
  messages: TransformMessage[],
  compressed: Set<string>,
  nudgeSeen: Set<string>,
  pressureThreshold: number,
  archivedCount: number,
  config: MemConfig,
  store?: MemoryStore,
  sessionId?: string,
  registryCitation?: { count: number; label: string } | null,
): string | null {
  const configPaused = config.contextCompression?.archivingPaused ?? false;
  const state = sessionId ? getCompressState(sessionId) : null;
  const high: string[] = [];
  const medium: string[] = [];
  let totalTokens = 0;
  let largest: { id: string; tokens: number } | null = null;
  // Bug 3 (2026-12-17 report): the header must be coherent — "largest" shows
  // the biggest ARCHIVABLE message when candidates exist, else the biggest
  // overall. It used to name the protected checkpoint (~25k tok) as "largest"
  // while listing 0 candidates, which read as a bug to the user.
  let largestFlagged: { id: string; tokens: number } | null = null;
  for (const msg of messages) {
    const id = msg.id;
    if (!id || compressed.has(id)) continue;
    const role = msg.role;
    if (role !== "user" && role !== "assistant") continue;
    // Bug 1: ids archivecontext already answered "unknown" are never
    // re-flagged — one unresolvable id used to burn ~15 retry turns.
    if (sessionId && isUnknownId(sessionId, id)) continue;
    // ONE tokenizer (Bug 3): the same number the tool floors and
    // memory_session_messages report — no more real/est divergence.
    const tokens = messageTokens(msg as SizableMessage);
    if (tokens <= 0) continue;
    // Pressure counting/largest stays over ALL messages (protected content
    // and receipts still occupy context) — only the FLAG decision uses the
    // shared predicate.
    totalTokens += tokens;
    if (!largest || tokens > largest.tokens) largest = { id, tokens };
    // ONE predicate with archivecontext's allFlagged selection (candidate.ts):
    // flaggable = has extractable text in ANY part, not protected, not a
    // receipt, at/above the floor. First-text-part-only checks here flagged
    // messages the bulk call skips forever — the 2026-12-18 nudge loop.
    const cand = allFlaggedCandidate(msg as SizableMessage, MEDIUM_PRIORITY_TOKENS);
    if (!cand) continue;
    if (!largestFlagged || cand.tokens > largestFlagged.tokens) {
      largestFlagged = { id, tokens: cand.tokens };
    }
    // Tag shows which measurement won (max rule) — keeps the line honest
    // without letting the two numbers diverge across digest vs tool.
    const est = estimateMessageTokens(msg as SizableMessage);
    const real = realMessageTokens(msg as SizableMessage) ?? 0;
    const tag = real > est ? "real" : "est";
    if (cand.tokens >= HIGH_PRIORITY_TOKENS) {
      high.push(`[message ${id}] (~${cand.tokens.toLocaleString()} tok, ${tag})`);
    } else {
      medium.push(`[message ${id}] (~${cand.tokens.toLocaleString()} tok, ${tag})`);
    }
  }
  if (totalTokens <= 0) return null;
  const pressurePct = Math.round((totalTokens / CONTEXT_LIMIT) * 100);
  const underPressure = totalTokens / CONTEXT_LIMIT >= pressureThreshold;
  const largestShown = largestFlagged ?? largest;
  const largestStr = largestShown ? `${largestShown.id} (${largestShown.tokens.toLocaleString()} tok)` : "—";
  // Bug 7 (2026-12-17 report): "Stop archiving!" had no channel — the digest
  // kept nudging for ~15 turns. When paused (or the consecutive-nudge budget
  // is exhausted) the dashboard stays (proprioception is still useful) but
  // the HIGH/MEDIUM flag lines and the archive instruction go quiet.
  const hasFlags = high.length > 0 || medium.length > 0;
  const budgetLeft = !state || state.nudgesSinceArchive < NUDGE_MAX_CONSECUTIVE;
  // Pause = per-session flag (archivecontext pause/resume) OR the config
  // default — either one silences the flag lines; the dashboard stays.
  const paused = Boolean(configPaused) || Boolean(state?.archivingPaused);
  const flagsShown = hasFlags && !paused && budgetLeft;
  if (state && hasFlags && flagsShown) state.nudgesSinceArchive++;
  if (state && !flagsShown && hasFlags) state.suppressedNudges++;
  // After NUDGE_MAX_CONSECUTIVE suppressed nudges, allow one more attempt
  // (the situation may have changed — e.g. the user unpaused via resume,
  // which already resets the counters).
  if (state && !flagsShown && hasFlags && state.suppressedNudges >= NUDGE_MAX_CONSECUTIVE) {
    state.nudgesSinceArchive = 0;
    state.suppressedNudges = 0;
  }
  // P3: the durable citation prefers the DB registry count over the
  // in-memory count — after opencode compaction the in-memory state loses
  // dead entries, which used to make "archived N" drop to 0 exactly when the
  // pointers disappeared. The registry survives; cite it.
  const archivedShown = registryCitation && registryCitation.count > archivedCount ? registryCitation.count : archivedCount;
  const citationStr = registryCitation ? ` | → memory(fetch, "${registryCitation.label}")` : "";
  // Marker goes through injectionMarker so markers/enabled flags are honored;
  // when visibility is off the line still shows (proprioception) minus prefix.
  const dashboardBody =
    `context ${pressurePct}% | ${high.length + medium.length} msg >${MEDIUM_PRIORITY_TOKENS.toLocaleString()} tok | largest ${largestStr} | archived ${archivedShown}${citationStr}`;
  const dashboard = injectionMarker(config, "context-compress", dashboardBody) || dashboardBody;
  // Persist a pressure sample for the management app's Context tab (pressure
  // history chart). Fire-and-forget — never block the transform.
  if (store && sessionId && typeof store.recordContextPressure === "function") {
    void store.recordContextPressure({ sessionId, pressurePct, totalTokens, archivedCount }).catch(() => null);
  }
  // Always-on proprioception: even with no candidates, the one-line dashboard
  // is injected every turn (deduped when unchanged). Bug 7: the nudge key
  // still includes the flag lists so unpausing/budget-reset re-emits flags
  // even when the dashboard line itself is unchanged.
  const nudgeKey = `${dashboard}|${flagsShown ? high.join(",") + "|" + medium.join(",") : "paused"}|${underPressure ? "IMP" : ""}`;
  if (nudgeSeen.has(nudgeKey)) return null;
  nudgeSeen.add(nudgeKey);
  const lines = [dashboard];
  if (flagsShown && high.length > 0) {
    lines.push(`  HIGH priority (archive these with archivecontext): ${high.join(", ")}`);
  }
  if (flagsShown && medium.length > 0) {
    lines.push(`  MEDIUM priority: ${medium.join(", ")}`);
  }
  if (flagsShown && (high.length > 0 || medium.length > 0)) {
    // P5 (archive-noise reduction): ONE compact instruction line instead of
    // the old 2-line id-usage explainer + pressure paragraph — the tool
    // description already documents selectors, and old/nudge ids going
    // "unknown" was the main source of noisy skip chatter.
    lines.push(
      underPressure
        ? `  PRESSURE ~${pressurePct}%: archive the flagged ids with archivecontext(allFlagged:true) — one call, no narration in your reply; skip anything protected.`
        : `  Archive flagged ids via archivecontext(allFlagged:true) when convenient — one call, no narration in your reply.`,
    );
  }
  return lines.join("\n");
}

export function createContextCompressTransformHandler(
  store: MemoryStore,
  config: MemConfig,
  currentSessionId: { value: string },
): PluginHooks {
  const ccConfig = config.contextCompression;
  if (!ccConfig?.enabled) {
    return {};
  }

  const nudgeSeen = new Set<string>();
  // Compaction markers persist in the message array after opencode compacts —
  // this set remembers which compaction events we already reset for.
  const seenCompactionKeys = new Set<string>();

  return {
    "messages": async (event: MessagesEvent) => {
      const out = event as unknown as { messages?: TransformMessage[] };
      if (!out.messages || out.messages.length === 0) return;

      const sessionId = currentSessionId?.value || "default";
      const state = getCompressState(sessionId);

      // COMPACTION RESET: scan for compaction messages and clear the block map
      // (message ids change after compaction — stale ids must not be pruned).
      // Also mark registry entries whose msgId is no longer in the view as
      // "compacted" so rebuilds only load prunable (live) entries and the
      // nudge stops suggesting messages that can never be pruned again.
      // GATED: the compaction marker PERSISTS in the message array after
      // opencode compacts, so without a seen-set this branch re-ran (and
      // re-wrote the registry) on every request. Only reset on a NEW marker.
      const compactionKey = compactionKeyOf(out.messages);
      if (compactionKey !== null && !seenCompactionKeys.has(compactionKey)) {
        seenCompactionKeys.add(compactionKey);
        const liveIds = new Set(out.messages.map((m) => m.id).filter((x): x is string => Boolean(x)));
        state.blocks.clear();
        nudgeSeen.clear();
        await markDeadCompressEntries(store, sessionId, liveIds);
        memLog("info", "context-compress", "Compaction detected — cleared compress state", { sessionId, compactionKey });
      }

      // Rebuild from DB when empty (session start / restart after compaction).
      if (state.blocks.size === 0) {
        await rebuildCompressState(store, sessionId);
      }

      // TURN-BOUNDARY GATE: the transform fires on EVERY model request,
      // including mid-turn tool loops (assistant tool call → tool result →
      // next model call within a single response). Pruning archived messages
      // or injecting the nudge between those tool calls interrupts the agent
      // (reported: "it prunes old messages and interrupts"). Only mutate the
      // message view at a true turn boundary — the last message is a fresh
      // user message. Mid-turn requests pass through untouched.
      const lastMsg = out.messages[out.messages.length - 1];
      const atTurnBoundary = lastMsg?.role === "user";
      if (!atTurnBoundary) return;

      const compressedIds = new Set(state.blocks.keys());

      // 1. Prune compressed messages (replace with synthetic placeholder).
      const pruned = replaceCompressedMessages(out.messages, sessionId, config);

      // 2. Priority nudge line after the last user message (deduped per turn).
      // Built BEFORE [message id] marker injection (2026-12-18 loop fix):
      // markers add ~8 tok to every text part, which pushed borderline
      // messages over the 500 floor in the digest while the tool measured
      // them raw — a permanent flag the bulk call could never satisfy. The
      // shared candidate predicate (candidate.ts) must judge raw text.
      // P3: read the durable registry citation from the DB first — this is
      // what keeps "archived N → fetch <registry>" visible after opencode
      // compaction has summarized the in-conversation pointers away.
      let registryCitation: { count: number; label: string } | null = null;
      registryCitation = await readRegistryCitation(store, sessionId);
      const nudge = buildNudgeLine(pruned, compressedIds, nudgeSeen, ccConfig?.nudgePressureThreshold ?? 0.6, state.blocks.size, config, store, sessionId, registryCitation);
      if (nudge) {
        const lastUserIdx = [...pruned].reverse().findIndex((m) => m.role === "user");
        if (lastUserIdx >= 0) {
          const insertAt = pruned.length - lastUserIdx;
          pruned.splice(insertAt, 0, {
            role: "user",
            parts: [{ type: "text" as const, text: nudge }],
          } as TransformMessage);
          recordInjection(config, "context-compress", "nudge: " + nudge.slice(0, 120));
        }
      }

      // 3. Inject [message <id>] markers on the remaining messages (after
      // the nudge measured them — see above). The nudge message itself has
      // no id, so it is skipped here.
      injectMessageMarkers(pruned, compressedIds);

      // In-place mutation is REQUIRED: OpenCode core keeps the original
      // `messages` array reference after the hook fires (prompt.ts passes
      // { messages: msgs } to the trigger, then continues with `msgs`).
      // Reassigning `out.messages = pruned` would be silently discarded —
      // only mutating the array object itself (length = 0 + push) reaches the
      // model request. Matches DCP's filterCompressedRanges pattern.
      // Guard: when no message was replaced, pruned IS out.messages (same
      // reference) — skip the copy to avoid self-emptying the array.
      if (pruned !== out.messages) {
        out.messages.length = 0;
        out.messages.push(...pruned);
      }
    },
  };
}