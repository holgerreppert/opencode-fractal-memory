import type { MemoryStore } from "../../storage/sqlite";
import type { MemConfig } from "../../infrastructure/config/config";
import type { MemoryNode as StoredMemoryNode } from "../../storage/types";
import { getPressurePhase } from "../../application/adaptive-pressure";
import { injectionMarker, recordInjection } from "../../application/injection-visibility";
import { getActiveRerankMode } from "../../application/dream-rsi";
import { isSubstantiveQuery } from "../../application/auto-retrieve/messages";
import { wasDownvotedThisSession } from "../../application/rate-dedup";
import { rerank } from "../../infrastructure/llm/rerank";
import { memLog } from "../../logging";
import { registerSessionCleanup } from "../../application/session-state";
import type { MessagesEvent, PluginHooks } from "./types";

interface MemoryNode {
  label?: string | null;
  id?: string;
  content?: string | null;
  type?: string | null;
  importance?: number | null;
  usefulnessScore?: number | null;
}

interface QueryResult {
  node?: MemoryNode | null;
  score?: number;
  level?: "summary" | "intermediate" | "detail";
}

interface PendingInjection {
  label: string;
  turn: number;
}

// Usefulness feedback loop: an injection is judged once, by observed agent
// behavior — not by asking. Used (agent passes the id/label into a memory
// tool, or cites the label in its own text) → usefulness +0.5, timesHelpful
// +1. Ignored past a grace window (3 turns, so slow agents aren't punished)
// → usefulness −0.25, floored at 0. Scale is 0–5 (ranking normalizes /5).
const USEFULNESS_BUMP = 0.5;
const USEFULNESS_DECAY = 0.25;
const JUDGE_GRACE_TURNS = 3;
const MIN_LABEL_MATCH_LEN = 8;

interface HookPart {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
}

interface HookMessage {
  role?: string;
  parts?: HookPart[];
}

/** Our own injected blocks also carry labels — never count those as "use". */
function isOwnInjectionText(text: string): boolean {
  return text.includes("<memory_context>") || text.includes("Reranked Memory Results");
}

/**
 * Band-preserving top-K: order candidates by the learned rerank mode but
 * keep at most `capPerLevel` entries per drilldown level so the
 * summary/intermediate/detail mix survives the reorder. Fill priority:
 * ranked∩cap → original∩cap → ranked → original, so diversity wins over
 * rank and the result is never shorter than min(take, results.length).
 */
function bandPreservingTop(
  results: QueryResult[],
  rankedIds: string[],
  take: number,
  capPerLevel: number,
): QueryResult[] {
  const byId = new Map<string, QueryResult>();
  for (const r of results) {
    if (r.node?.id) byId.set(r.node.id, r);
  }
  const out: QueryResult[] = [];
  const counts: Record<string, number> = {};
  const tryPush = (r: QueryResult, cap: boolean): void => {
    if (out.includes(r) || out.length >= take) return;
    const lvl = r.level ?? "detail";
    if (cap && (counts[lvl] ?? 0) >= capPerLevel) return;
    counts[lvl] = (counts[lvl] ?? 0) + 1;
    out.push(r);
  };
  const ranked = rankedIds.map(id => byId.get(id)).filter((r): r is QueryResult => r !== undefined);
  const passes: Array<Array<QueryResult>> = [ranked, results, ranked, results];
  for (let p = 0; p < passes.length && out.length < take; p++) {
    const cap = p < 2;
    for (const r of passes[p]!) {
      tryPush(r, cap);
      if (out.length >= take) break;
    }
  }
  return out;
}

async function judgePriorInjections(
  store: MemoryStore,
  pending: Map<string, PendingInjection>,
  turn: number,
  messages: HookMessage[],
  sessionId: string,
): Promise<void> {
  if (pending.size === 0) return;
  // Evidence = what the AGENT did: memory-tool inputs + its own text.
  // Tool results and our injected blocks are excluded (self-match).
  const evidence: string[] = [];
  for (const m of messages) {
    for (const p of m.parts ?? []) {
      if (p.type === "tool_use" && (p.name === "memory" || p.name?.startsWith("memory_")) && p.input !== undefined) {
        try {
          evidence.push(JSON.stringify(p.input));
        } catch {
          // ignore unserializable input
        }
      } else if ((p.type === "text" || p.type === "reasoning") && m.role === "assistant" && p.text && !isOwnInjectionText(p.text)) {
        evidence.push(p.text);
      }
    }
  }
  for (const [id, p] of pending) {
    const used = evidence.some(h => h.includes(id) || (p.label.length >= MIN_LABEL_MATCH_LEN && h.includes(p.label)));
    try {
      if (used) {
        const node = await store.getNode(id).catch(() => null);
        if (node) {
          await store.updateNode(id, {
            usefulnessScore: Math.min(5, (node.usefulnessScore ?? 0) + USEFULNESS_BUMP),
            timesHelpful: (node.timesHelpful ?? 0) + 1,
          }).catch(() => { /* node may be deleted concurrently */ });
          memLog("debug", "messages-transform", "Usefulness +: injected node was used by the agent", { label: p.label });
        }
        pending.delete(id);
        try {
          await store.recordInjectionNodeVerdict(sessionId, id, true);
        } catch { /* metrics verdict is best-effort */ }
      } else if (turn - p.turn >= JUDGE_GRACE_TURNS) {
        const node = await store.getNode(id).catch(() => null);
        if (node) {
          await store.updateNode(id, {
            usefulnessScore: Math.max(0, (node.usefulnessScore ?? 0) - USEFULNESS_DECAY),
          }).catch(() => { /* ignore */ });
          memLog("debug", "messages-transform", "Usefulness −: injected node ignored past grace window", { label: p.label });
        }
        pending.delete(id);
        try {
          await store.recordInjectionNodeVerdict(sessionId, id, false);
        } catch { /* metrics verdict is best-effort */ }
      }
    } catch {
      // judging must never break injection
    }
  }
}

function formatMemoryBlock(results: QueryResult[], downvotedIds?: Set<string>): string {
  const lines: string[] = [];
  const inviteIds: string[] = [];
  lines.push("<memory_context>");
  for (const r of results) {
    const node = r.node;
    if (!node?.content) continue;
    const label = node.label ?? node.id ?? "unknown";
    const type = node.type ?? "note";
    const importance = node.importance ?? 0.5;
    const snippet = (node.content ?? "").slice(0, 300);
    lines.push(`  <entry label="${label}" type="${type}" importance="${importance.toFixed(2)}">`);
    lines.push(`    ${snippet}`);
    lines.push(`  </entry>`);
    // Bug 5 (2026-12-17 report): suggest the node ID, not just the label —
    // `rate` by label failed ("dot:agents-md not found") while the ID always
    // resolves. One line per entry so one call per entry stays true.
    if (node.id && !(downvotedIds?.has(node.id) ?? false)) {
      inviteIds.push(`id="${node.id}" (${label})`);
    }
  }
  lines.push("</memory_context>");
  // Explicit rating invitation: the agent is aware of rating only if asked.
  // Bug 4: entries the agent already downvoted this session are dropped from
  // the invite — "stop asking" was part of the report.
  if (inviteIds.length > 0) {
    lines.push(`<!-- If an entry helped your answer — or wasted tokens on irrelevance — rate it (one call per entry, prefer id): learn(mode="rate", id="<node-id>", helpful=true|false). Entries: ${inviteIds.join(", ")} -->`);
  }
  return lines.join("\n");
}

export function createMessagesTransformHandler(
  store: MemoryStore,
  config: MemConfig,
  currentSessionId: { value: string },
): PluginHooks {
  const arConfig = config.autoRetrieve;
  if (!arConfig?.enabled) {
    return {};
  }

  // Per-session injection ledger: a node injected once in a session is never
  // re-injected in the same session (anti-flood dedup), AND each injection
  // is judged exactly once by the usefulness feedback loop above (used →
  // bump, ignored past grace → decay). The old multiplicative recency
  // penalty (0.3 floor) suppressed ALL injection of durable knowledge
  // instead of just preventing repeats. Dedup lets a relevant old node be
  // injected exactly once per session, then makes room for the next-best
  // candidates on later turns.
  const injectedPerSession = new Map<string, Set<string>>();
  // Last memory-context injection per session — enforces the documented
  // autoRetrieve.injectionCooldownMs rate limit (0 = disabled).
  const lastInjectionAt = new Map<string, number>();
  const pendingJudge = new Map<string, Map<string, PendingInjection>>();
  const turnBySession = new Map<string, number>();
  // pendingJudge/turnBySession are plain session-keyed maps with no eviction —
  // register them for session.deleted teardown (audit #10).
  registerSessionCleanup("messages-transform:pendingJudge", (sid) => { pendingJudge.delete(sid); turnBySession.delete(sid); });
  // OpenCode re-fires chat.messages.transform on every tool-loop LLM request
  // with the same last user text — dedup so drilldownQuery (3 hybrid searches
  // each) doesn't re-run several times per second for an unchanged query.
  const DRILLDOWN_TTL_MS = 30_000;
  const drilldownCache = new Map<string, { at: number; results: QueryResult[] }>();
  // Per-stage latency (ms, one decimal) → injection_metrics.stage_timings.
  const ms = (t: number) => Math.round((performance.now() - t) * 10) / 10;

  return {
    "messages": async (event: MessagesEvent) => {
      const tHook = performance.now();
      const out = event as unknown as {
        messages: Array<{ role?: string; parts: Array<{ type?: string; text?: string }> }>;
      };

      if (!out.messages || out.messages.length < 3) return;

      const lastUserMsg = [...out.messages].reverse().find(m => m.role === "user");
      if (!lastUserMsg) return;

      const userText = lastUserMsg.parts?.filter(p => p.type === "text").map(p => p.text).join(" ") ?? "";
      if (!userText || userText.length < 10) return;
      // Injection-quality (decision 2026-12-24, "A"): content-free user turns
      // (acks/thanks/meta-continue padded past the length guard) carry no
      // retrieval signal — skip search + injection for this turn.
      if (!isSubstantiveQuery(userText)) return;

      const sessionId = currentSessionId?.value || "default";
      try {
        // Cache key = normalized raw text (trim + lowercase + whitespace
        // collapse): OpenCode re-fires this hook on every tool-loop LLM
        // request with a near-identical last-user text, and trivial case/
        // spacing differences used to miss the cache and re-pay the full
        // drilldown search (RAG efficiency review #6).
        const cacheKey = `${sessionId} ${userText.trim().toLowerCase().replace(/\s+/g, " ")}`;
        const now = Date.now();
        let cached = drilldownCache.get(cacheKey);
        if (cached && now - cached.at > DRILLDOWN_TTL_MS) {
          drilldownCache.delete(cacheKey);
          cached = undefined;
        }
        if (!cached && drilldownCache.size > 32) {
          const oldest = drilldownCache.keys().next().value;
          if (oldest !== undefined) drilldownCache.delete(oldest);
        }
        // Start the drilldown search NOW and run dedup-hydration + prior-
        // injection judging while it executes — neither reads the search
        // results (efficiency #5: search ~600ms and hydrate ~256ms used to
        // run strictly serial). No `await` happens between creating searchP
        // and awaiting it below, so its rejection handler attaches in the
        // same synchronous stretch (no unhandled-rejection window).
        const tSearch = performance.now();
        const searchP = (async (): Promise<QueryResult[]> => {
          if (cached) return cached.results;
          const freshResults = (await store.drilldownQuery(userText, 5, store.projectName)) as QueryResult[];
          drilldownCache.set(cacheKey, { at: now, results: freshResults });
          return freshResults;
        })();

        const apConfig = config.adaptivePressure;
        const phase = apConfig?.enabled ? getPressurePhase(apConfig) : "normal";

        // Importance gate: ranking.gate.minScore applies in ALL phases.
        // Importance is the calibrated linear-model relevance ([0,1],
        // absolute scale) — recency no longer multiplies it, so old-but-
        // relevant nodes can pass. Pressure-aware phases raise the bar
        // further (0.6 aggressive / 0.8 critical). Repeats are handled by
        // the per-session dedup below, not by score decay.
        const baseMinImp = config.autoInjection?.minScore ?? config.autoRetrieve?.minInjectionScore ?? config.ranking?.gate?.minScore ?? 0.3;
        const minImp = phase === "critical" ? 0.8 : phase === "aggressive" ? Math.max(0.6, baseMinImp) : baseMinImp;

        let seen = injectedPerSession.get(sessionId);
        let hydrateMs: number | undefined;
        let hydrateP: Promise<void> = Promise.resolve();
        if (!seen) {
          const fresh = new Set<string>();
          seen = fresh;
          injectedPerSession.set(sessionId, fresh);
          if (injectedPerSession.size > 32) {
            const evicted = injectedPerSession.keys().next().value as string;
            injectedPerSession.delete(evicted);
            lastInjectionAt.delete(evicted);
          }
          // Restart-proof dedup: the in-memory ledger alone let the same node
          // be injected 50×+ in one long-lived session (in-memory resets on
          // every plugin/OpenCode restart — injection_metrics forensics on
          // ses_df26a7…: top node 51× across days). Seed from persisted
          // post-rerank ids so "once per session" survives restarts.
          // Fail-open: any error → in-memory-only dedup (also covers test
          // stores that don't implement the API).
          hydrateP = (async () => {
            try {
              const tHydrate = performance.now();
              const prior = await store.getInjectionNodeIds(sessionId, 200);
              hydrateMs = ms(tHydrate);
              for (const id of prior) fresh.add(id);
              if (prior.length > 0) {
                memLog("debug", "messages-transform", "Hydrated injection dedup from history", { sessionId, count: prior.length });
              }
            } catch {
              // fail-open: dedup degrades to in-memory only
            }
          })();
        }
        let pending = pendingJudge.get(sessionId);
        if (!pending) {
          pending = new Map<string, PendingInjection>();
          pendingJudge.set(sessionId, pending);
        }
        const pendingMap = pending;
        const turn = (turnBySession.get(sessionId) ?? 0) + 1;
        turnBySession.set(sessionId, turn);

        // Judge prior injections by observed use before retrieving new ones.
        // Judging consumes the pending entry but never touches the dedup set.
        // Runs concurrently with the drilldown search (efficiency #5) — it
        // only reads messages + the pending map, never the search results.
        let judgeMs = 0;
        const judgeP = (async () => {
          const tJudge = performance.now();
          try {
            await judgePriorInjections(store, pendingMap, turn, out.messages, sessionId);
          } catch {
            // judging must never break injection
          }
          judgeMs = ms(tJudge);
        })();

        // Settle the three concurrent tasks here: searchP's rejection handler
        // was attached without an intervening `await` (see above), hydrateP
        // and judgeP never reject (internal fail-open catches).
        const results = await searchP;
        const searchMs = ms(tSearch);
        await hydrateP;
        await judgeP;

        // Reference-type nodes (default: research) are browsed, not injected:
        // they match keywords (e.g. anything about "memory") while missing
        // task intent, and their size dominates the injection budget.
        const excludedTypes = new Set(arConfig.excludeTypes ?? ["research"]);
        let filtered = results.filter(r => r.node?.content && !(r.node?.id && seen.has(r.node.id)) && !(r.node?.type && excludedTypes.has(r.node.type)));
        const preGateCount = filtered.length;
        // Bug 4 (2026-12-17 report): usefulness must actually gate injection.
        // A node downvoted 15+ times (usefulness → 0) kept getting re-injected
        // because only importance was gated. Floor raised 2026-12-24
        // (injection-quality decision A): the old >0 floor let 0.03-class
        // nodes through (14,099-row audit) — now usefulness < 0.5 never
        // injects (null/undefined = never rated → allowed at 1).
        const beforeUsefulness = filtered.length;
        filtered = filtered.filter(r => (r.node?.usefulnessScore ?? 1) >= 0.5);
        if (beforeUsefulness - filtered.length > 0) {
          memLog("debug", "messages-transform", `Usefulness floor: skipped ${beforeUsefulness - filtered.length} node(s) with usefulness < 0.5`);
        }
        filtered = filtered.filter(r => (r.node?.importance ?? 0) >= minImp);
        if (preGateCount - filtered.length > 0) {
          memLog("debug", "messages-transform", `Importance gate: skipped ${preGateCount - filtered.length}/${preGateCount} low-importance nodes (min=${minImp}, phase=${phase})`);
        }

        if (filtered.length === 0) return;

        // Rate limit (autoRetrieve.injectionCooldownMs, default 30s): at most
        // one memory-context injection per window per session. Judging above
        // already ran; only new injection is deferred. Zod defaults the value
        // to 30000; 0 disables the limit.
        const cooldownMs = arConfig.injectionCooldownMs ?? 30000;
        if (cooldownMs > 0) {
          const lastAt = lastInjectionAt.get(sessionId);
          if (lastAt !== undefined && Date.now() - lastAt < cooldownMs) {
            memLog("debug", "messages-transform", "Injection cooldown active, deferring", { sessionId, cooldownMs });
            return;
          }
        }

        // Learned strategy application (Dream-RSI loop closure): when replay
        // has crowned a rerank strategy, reorder the drilldown candidates by
        // that mode before the top-3 cut; the row then logs the applied mode
        // so replay attributes feedback to the pipeline that really ran.
        // Drilldown winner or no learned mode → natural level-banded order.
        // Failure falls back to drilldown order — injection never breaks.
        let injectedNodes = filtered.slice(0, 3);
        let appliedStrategy = "drilldown";
        let rerankMs: number | undefined;
        // Exploration quota (Dream-RSI rule 3): a share of injections skips
        // the learned mode so the window keeps getting drilldown-produced
        // rows — without counterfactual data the incumbent's neutral self
        // rows (agreement 0.8) hold the seat forever under hysteresis.
        const explorationRate = config.dreamRsi?.explorationRate ?? 0.2;
        const exploring = config.dreamRsi?.applyToInjection !== false
          && explorationRate > 0
          && Math.random() < explorationRate;
        if (exploring) {
          memLog("debug", "messages-transform", `exploration quota hit (rate=${explorationRate}): keeping drilldown order for counterfactual row`);
        } else if (config.dreamRsi?.applyToInjection !== false) {
          const tRerank = performance.now();
          try {
            const learnedMode = await getActiveRerankMode(store);
            if (learnedMode !== undefined && filtered.length > 1) {
              const candidates = filtered
                .map(r => r.node)
                .filter((n): n is MemoryNode => n !== null && n !== undefined);
              const ranked = await rerank({
                mode: learnedMode,
                query: userText,
                candidates: candidates as unknown as StoredMemoryNode[],
                topK: Math.min(3, candidates.length),
                source: "messages-transform:learned",
              });
              if (ranked.length > 0) {
                const ordered = bandPreservingTop(filtered, ranked.map(n => n.id), 3, 2);
                // Attribute only when the order actually changed — if rerank
                // was a no-op (too few candidates), the row is drilldown's.
                const changed = ordered.some((r, i) => r !== injectedNodes[i]) || ordered.length !== injectedNodes.length;
                if (changed) {
                  injectedNodes = ordered;
                  appliedStrategy = learnedMode;
                }
              }
            }
          } catch (err) {
            memLog("debug", "messages-transform", `learned rerank unavailable, keeping drilldown order: ${String(err)}`);
          }
          rerankMs = ms(tRerank);
        }

        // Bug 4: the invite never suggests entries already downvoted this
        // session ("stop asking" from the report).
        const downvoted = new Set(
          injectedNodes
            .map(r => r.node?.id)
            .filter((id): id is string => id !== undefined && wasDownvotedThisSession(sessionId, id)),
        );
        const memoryBlock = formatMemoryBlock(injectedNodes, downvoted);
        if (!memoryBlock) return;
        for (const r of injectedNodes) {
          if (r.node?.id) {
            seen.add(r.node.id);
            pending.set(r.node.id, { label: r.node.label ?? r.node.id, turn });
          }
        }
        lastInjectionAt.set(sessionId, Date.now());
        const marker = injectionMarker(config, "memory-context", `${injectedNodes.length} node(s), phase=${phase}`) + "\n";
        const body = `${marker}[Relevant context from memory]\n${memoryBlock}`;
        recordInjection(config, "memory-context", `${injectedNodes.length} node(s): ${injectedNodes.map(r => r.node?.label ?? r.node?.id).join(", ")} (phase=${phase})`);

        out.messages.splice(out.messages.length - 1, 0, {
          role: "user",
          parts: [{
            type: "text" as const,
            text: body,
          }],
        });
        const nodeTypes: Record<string, number> = {};
        for (const r of injectedNodes) {
          const t = r.node?.type ?? "unknown";
          nodeTypes[t] = (nodeTypes[t] ?? 0) + 1;
        }

        const injectedContent = injectedNodes.map(r => ({
          label: r.node?.label ?? r.node?.id ?? "unknown",
          type: r.node?.type ?? "unknown",
          snippet: (r.node?.content ?? "").slice(0, 300),
        }));
        const postRerankIds = injectedNodes.map(r => r.node?.id).filter((id): id is string => id !== undefined);

        store.logInjectionMetrics(currentSessionId.value, {
          injectedNodeCount: injectedNodes.length,
          // Measure what was actually injected (the truncated memory block),
          // not full node content — the old formula overstated cost ~10x.
          injectedTokens: memoryBlock.length / 4,
          injectionMode: "messages_transform",
          queryText: userText.slice(0, 2000),
          injectedNodeTypes: nodeTypes,
          injectedContent,
          // Dream-RSI replay scores overlap against these — without them every
          // messages_transform row scored exactly 0.2 (overlap forced to 0).
          postRerankIds,
          rerankStrategy: appliedStrategy,
          // Per-stage latency (ms) — feed the efficiency-review "measure first"
          // rule; search includes the drilldown cache lookup.
          stageTimings: {
            search: searchMs,
            ...(hydrateMs !== undefined ? { hydrate: hydrateMs } : {}),
            judge: judgeMs,
            ...(rerankMs !== undefined ? { rerank: rerankMs } : {}),
            total: ms(tHook),
          },
        }).catch((err: unknown) => memLog("warn", "messages-transform", `injection metric error: ${String(err)}`));

        memLog("debug", "messages-transform", "Injected structured memory context", {
          count: injectedNodes.length,
          labels: injectedNodes.map(r => r.node?.label).join(", "),
          phase,
        });
      } catch (err) {
        memLog("debug", "messages-transform", "Memory injection via messages.transform failed", {
          error: String(err),
        });
      }
    },
  };
}
