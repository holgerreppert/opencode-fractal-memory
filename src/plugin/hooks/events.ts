import type { MemoryStore } from "../../storage/sqlite";
import type { MemConfig } from "../../infrastructure/config/config";
import { memLog, setSessionId, appendSessionLog } from "../../logging";
import { distillRules, runConsolidation, applyScoreDecay, extractSessionLessons, captureSessionWork } from "../../application";
import { captureSessionIntent } from "../../application/intent-observer";
import { clearIntentNudge } from "../../application/intent-nudge";
import { drainPendingExtractions, ollamaExtract, warmupExtractionModel } from "../../application/command-compression";
import { getSessionCache, recordSessionCache } from "../../application/command-compression/hook-support";
import { cleanupMiddleTermCaptures } from "../state";
import { registerSessionCleanup, forgetSession } from "../../application/session-state";
import { ensureBackgroundGraph } from "../../application/graph/build";
import { replaySessionQueries, formatReplayResult, persistBestStrategy, sweepNodeRatings, adaptBeta, recordSweepOnPersist } from "../../application/dream-rsi";
import { stampSessionOutcome } from "../../application/outcome-grounding";
import { runAutoArchive } from "../../application/context-compression/auto-archive";
import type { SessionApi } from "../session-api";
import type { PluginHooks } from "./types";

export function createEventHandler(
  store: MemoryStore,
  config: MemConfig,
  client: SessionApi | undefined,
  managementServer: { start: () => void; stop: () => void },
  directory: string,
): PluginHooks {
  let activeSessionCount = 0;
  const sl = () => config?.sessionLog?.enabled;

  // End-of-round tasks (formerly session.idle-only). Verified 2026-10-28 via
  // event tracing: opencode 2.x does NOT emit session.idle or
  // session.status{idle} on the plugin event stream — session.execution.succeeded
  // is the only reliable round-end signal — so all three event types funnel
  // into this deduped runner (multiple triggers may land within seconds).
  const lastRunAt = new Map<string, number>();
// Unbounded session→timestamp map — torn down on session.deleted (audit #10).
registerSessionCleanup("events:lastRunAt", (sid) => { lastRunAt.delete(sid); });
  const RUN_DEDUP_MS = 20_000;
  const runIdleTasks = async (
    sessionId: string,
    properties: Record<string, unknown>,
    trigger: string,
  ): Promise<void> => {
    const now = Date.now();
    const last = lastRunAt.get(sessionId) ?? 0;
    if (now - last < RUN_DEDUP_MS) {
      memLog("debug", "events", "end-of-round tasks deduped", { sessionId, trigger });
      return;
    }
    lastRunAt.set(sessionId, now);
    memLog("info", "events", "end-of-round tasks", { sessionId, trigger });

    const tasks: string[] = [];
    if (config?.autoLessons?.enabled) {
      extractSessionLessons(store, config.autoLessons, sessionId, client).then(msg =>
        memLog("info", "auto-lessons", msg)
      ).catch(err => memLog("error", "auto-lessons", "Failed", { error: String(err) }));
      tasks.push("lessons");
    }
    if (config?.autoCapture?.enabled) {
      captureSessionWork(store, config.autoCapture, sessionId, client).then(msg =>
        memLog("info", "auto-capture", msg)
      ).catch(err => memLog("error", "auto-capture", "Failed", { error: String(err) }));
      tasks.push("capture");
    }
    // Intent observation (V2 re-home of the V1 text.complete observer):
    // always-on like the original — no config gate — so the
    // usefulness-vector corpus keeps growing. Fire-and-forget, deduped
    // by message id inside the observer.
    if (client) {
      captureSessionIntent(store, sessionId, client).then(msg =>
        memLog("info", "intent", msg, { sessionId })
      ).catch(err => memLog("error", "intent", "Failed", { sessionId, error: String(err) }));
      tasks.push("intent");
    }
    if (config?.autoDistill?.enabled) {
      distillRules(store, config.autoDistill, sessionId, client).then(msg =>
        memLog("info", "auto-distill", msg)
      ).catch(err => memLog("error", "auto-distill", "Failed", { error: String(err) }));
      tasks.push("distill");
    }
    if (config?.autoConsolidate?.enabled) {
      runConsolidation(store, config.autoConsolidate, sessionId).then(msg =>
        memLog("info", "consolidation", msg)
      ).catch(err => memLog("error", "consolidation", "Failed", { error: String(err) }));
      tasks.push("consolidation");
    }
    if (config?.predictiveRating?.enabled) {
      applyScoreDecay(store, config.predictiveRating).then(msg =>
        memLog("info", "predictive-rating", msg)
      ).catch(err => memLog("error", "predictive-rating", "Decay failed", { error: String(err) }));
      tasks.push("decay");
    }

    if (config?.graph?.enabled) {
      const root = directory;
      const maxFiles = config.graph.maxFiles ?? 5000;
      ensureBackgroundGraph(root, maxFiles);
      tasks.push("graph-rebuild");
    }

    // Outcome grounding: infer the session's task outcome from
    // session_metrics and stamp it onto injection_metrics rows that have
    // none, so replay scores can ground in real outcomes. Runs before the
    // Dream-RSI replay below (which reads those rows). Feature-detected —
    // partial stores skip silently.
    try {
      await stampSessionOutcome(store, sessionId);
    } catch (err) {
      memLog("warn", "events", "Outcome stamping failed", { sessionId, error: String(err) });
    }

    // P1 policy auto-archive (archive-noise reduction): deterministic
    // round-end archiving of old + big + non-protected messages, so the
    // agent no longer needs per-turn nudge/id handling. Digest is logged,
    // never narrated (P5). Feature-detected — partial configs/mocks skip.
    try {
      const archiveDigest = await runAutoArchive(store, config, sessionId, client);
      if (archiveDigest) tasks.push("auto-archive");
    } catch (err) {
      memLog("warn", "events", "Policy auto-archive failed", { sessionId, error: String(err) });
    }

    // Dream-RSI: replay session queries against alternative strategies
    if (config?.dreamRsi?.enabled !== false) {
      try {
        const { generateEmbedding } = await import("../../infrastructure/llm/embeddings");
        const embed = async (text: string) => generateEmbedding(text);
        const adapted = await adaptBeta(store, {
          maxRevisions: 2,
          costWeight: 0.1,
          parallelismWeight: 0.05,
          shrinkageN0: config.dreamRsi?.shrinkageN0 ?? 8,
          holdoutSplit: config.dreamRsi?.holdoutSplit ?? true,
          maxQueries: config.dreamRsi?.replayQueries ?? 200,
        });
        const replayResult = await replaySessionQueries(
          store, embed, sessionId, adapted.config,
        );
        if (replayResult.skipped === "no-new-data") {
          // Delta trigger: nothing new to learn — don't re-persist (the
          // signature already lives on the active-strategy node).
          memLog("info", "dream-rsi", formatReplayResult(replayResult));
          tasks.push("replay(skip)");
        } else if (replayResult.queriesReplayed > 0) {
          memLog("info", "dream-rsi", formatReplayResult(replayResult));
          tasks.push(`replay(${replayResult.queriesReplayed}q,${replayResult.bestStrategyId})`);
          await persistBestStrategy(store, replayResult, adapted.adaptation, {
            switchMargin: config.dreamRsi?.switchMargin ?? 0.05,
          });
        }
      } catch (err) {
        memLog("error", "dream-rsi", "Replay failed", { error: String(err) });
      }

      try {
        const sweepResult = await sweepNodeRatings(store);
        if (sweepResult.promoted > 0 || sweepResult.demoted > 0 || sweepResult.superseded > 0) {
          memLog("info", "dream-rsi", `Sweep: ${sweepResult.promoted} promoted, ${sweepResult.demoted} demoted, ${sweepResult.superseded} superseded`);
          tasks.push(`sweep(${sweepResult.promoted}↑${sweepResult.demoted}↓${sweepResult.superseded}×)`);
        }
        await recordSweepOnPersist(store, sweepResult);
      } catch (err) {
        memLog("error", "dream-rsi", "Sweep failed", { error: String(err) });
      }
    }

    // Deferred Ollama extraction drain: outputs queued by the compress
    // hook (non-blocking) get extracted here with a long timeout. Results
    // populate the session cache so repeat outputs compress instantly.
    if (config?.commandCompression?.ollamaExtraction?.enabled) {
      const extConfig = config.commandCompression.ollamaExtraction;
      if (extConfig.deferToIdle !== false) {
        void warmupExtractionModel(extConfig);
        const idleTimeoutMs = 120000;
        const batch = drainPendingExtractions();
        if (batch.length > 0) {
          memLog("info", "compress", "idle drain started", { sessionId, queued: batch.length });
          void (async () => {
            let extractedCount = 0;
            for (const item of batch) {
              try {
                const extracted = await ollamaExtract(item.output, item.command, {
                  ...extConfig,
                  timeoutMs: idleTimeoutMs,
                });
                if (extracted) {
                  const cache = getSessionCache(item.sessionId);
                  recordSessionCache(cache, item.output, extracted, "ollama-extract");
                  extractedCount++;
                }
              } catch {
                // Best-effort per item — continue draining the rest.
              }
            }
            memLog("info", "compress", "idle drain complete", { sessionId, queued: batch.length, extracted: extractedCount });
          })().catch(err => memLog("error", "compress", "Idle drain failed", { sessionId, error: String(err) }));
          tasks.push(`extract-drain(${batch.length})`);
        }
      }
    }

    if (sl()) {
      const duration = (properties.activeDurationMs as number) ?? 0;
      const durStr = duration >= 60000 ? `${(duration / 60000).toFixed(0)}m` : `${(duration / 1000).toFixed(0)}s`;
      appendSessionLog(`[${new Date().toISOString()}] SESSION IDLE | id=${sessionId} | duration=${durStr} | trigger=${trigger} | tasks=${tasks.join(",") || "none"}`);
    }
  };

  return {
    "event": async (_input: unknown) => {
      // The registration layer maps the runtime event onto `{type, properties}`
      // (payload arrives in `data`); a null/undefined event is ignored.
      const input = _input as { type?: string; properties?: Record<string, unknown> } | null | undefined;
      if (!input) return;
      const type = typeof input.type === "string" ? input.type : "";
      const properties = input.properties ?? {};

      if (type === "session.created") {
        // V2 `data` may carry {sessionID, info} or only sessionID — accept either.
        const sessionId =
          (properties.info as { id?: string } | undefined)?.id ??
          (properties.sessionID as string | undefined) ??
          "unknown";
        await store.createSessionMetrics(sessionId);
        setSessionId(sessionId);
        activeSessionCount++;
        managementServer.start();
        if (sl()) {
          const project = (properties.info as { projectName?: string } | undefined)?.projectName ?? "";
          appendSessionLog(`[${new Date().toISOString()}] SESSION CREATED | id=${sessionId} | project=${project}`);
        }
      } else if (type === "session.idle") {
        const sessionId = (properties.sessionID as string | undefined) ?? "unknown";
        if (sessionId !== "unknown") {
          await store.updateSessionMetrics(sessionId, { endedAt: Date.now(), status: "completed" });
        }
        await runIdleTasks(sessionId, properties, "session.idle");
      } else if (type === "session.status") {
        // V2 `data.status` is {type:"idle"} | {type:"retry"...} | …
        const status = properties.status as { type?: string } | undefined;
        const sessionId = (properties.sessionID as string | undefined) ?? "unknown";
        if (status?.type === "idle") {
          if (sessionId !== "unknown") {
            await store.updateSessionMetrics(sessionId, { endedAt: Date.now(), status: "completed" });
          }
          await runIdleTasks(sessionId, properties, "session.status");
        }
      } else if (type === "session.execution.succeeded") {
        // V2 verified round-end signal (2026-10-28 event trace): opencode 2.x
        // does NOT emit session.idle/session.status{idle} to plugins — this is
        // the reliable per-round completion event. Mirrors V1 idle semantics
        // (V1 idle was also per-round): end-stamp the metrics row and run the
        // same deduped end-of-round tasks.
        const sessionId = (properties.sessionID as string | undefined) ?? "unknown";
        if (sessionId !== "unknown") {
          await store.updateSessionMetrics(sessionId, { endedAt: Date.now(), status: "completed" });
          await runIdleTasks(sessionId, properties, "session.execution.succeeded");
        }
      } else if (type === "session.deleted") {
        activeSessionCount = Math.max(0, activeSessionCount - 1);
        const sessionId = (properties.sessionID as string) ?? "unknown";
        clearIntentNudge(sessionId);
        // Drop every registered session-keyed module state (counters, caches,
        // pending queues) so nothing leaks for the process lifetime (audit #10).
        forgetSession(sessionId);
        if (sl()) {
          appendSessionLog(`[${new Date().toISOString()}] SESSION DELETED | id=${sessionId} | active=${activeSessionCount}`);
        }
        if (activeSessionCount === 0) {
          managementServer.stop();
        }
      } else if (type === "session.compacted") {
        const sessionId = (properties.sessionID as string) ?? "unknown";
        const tasks: string[] = [];

        try {
          const cleaned = await cleanupMiddleTermCaptures(store);
          if (cleaned > 0) tasks.push(`cleanup(${cleaned})`);
        } catch (err) {
          memLog("warn", "compaction", "Cleanup failed", { sessionId, error: String(err) });
        }

        if (config?.predictiveRating?.enabled) {
          applyScoreDecay(store, config.predictiveRating).then(msg => {
            memLog("info", "predictive-rating", msg);
          }).catch(err => memLog("error", "predictive-rating", "Decay failed", { error: String(err) }));
          tasks.push("decay");
        }

        if (config?.autoConsolidate?.enabled) {
          runConsolidation(store, config.autoConsolidate, sessionId).then(msg =>
            memLog("info", "consolidation", msg)
          ).catch(err => memLog("error", "consolidation", "Failed", { error: String(err) }));
          tasks.push("consolidation");
        }

        if (sl()) {
          appendSessionLog(`[${new Date().toISOString()}] COMPACTED | id=${sessionId} | tasks=${tasks.join(",") || "none"}`);
        }
        memLog("info", "compaction", "Post-compaction tasks completed", { sessionId, tasks: tasks.join(",") || "none" });
      }
    },
  };
}
