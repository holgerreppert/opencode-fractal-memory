import * as fs from "node:fs";
import * as path from "node:path";
import { createSqliteMemoryStore, type MemoryStore } from "../storage/sqlite";
import type { MemConfig } from "./config/config";
import { loadMemConfig } from "./config/config";
import { generateEmbeddingWithSegments } from "./llm/embeddings";
import { ensureModels, ensureAgentFiles, ensureCommandFiles } from "../ensure-models";
import { createAutoRetrieveHook } from "../application";
import { runHistorySweep } from "../application/context-compression/sweep";
import type { SessionApi } from "../domain/ports/SessionApi";
import { startManagementServer } from "../management-server";
import { SEED_NODES } from "../seed-nodes";
import { memLog, setLogLevel } from "../logging";
import { setCacheConfig } from "../application/cache";
import { cleanupMiddleTermCaptures } from "../plugin/state";

export interface ApplicationContext {
  store: MemoryStore;
  memConfig: MemConfig;
  managementStarted: boolean;
  globalDbPath?: string;
}

const HISTORY_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

async function ensureSeedRules(store: MemoryStore): Promise<void> {
  let created = 0;
  let updated = 0;
  let errors = 0;
  const updatedLabels: string[] = [];
  for (const seed of SEED_NODES) {
    try {
      const existing = await store.getNodeByLabel("global", seed.label);
      const needsUpdate =
        (existing.content ?? "") !== (seed.content ?? "") ||
        (existing.summary ?? null) !== (seed.summary ?? null);
      if (needsUpdate) {
        await store.updateNode(existing.id, {
          content: seed.content,
          summary: seed.summary ?? undefined,
          // clear embedding — old vector stale after content change, background task will re-embed
          embedding: null as unknown as number[],
        } as unknown as Parameters<typeof store.updateNode>[1]);
        updated++;
        updatedLabels.push(seed.label);
      }
    } catch {
      try {
        const expired = await store.getNodeByLabel("global", seed.label, true);
        await store.updateNode(expired.id, {
          content: seed.content,
          summary: seed.summary ?? undefined,
          ttlDays: null,
          sticky: true,
        });
        updated++;
        updatedLabels.push(`${seed.label}:revived`);
      } catch {
        try {
          await store.createNode({
            scope: "global",
            label: seed.label,
            content: seed.content,
            summary: seed.summary ?? null,
            type: (seed.type as "event" | "episode" | "concept" | "summary" | "core" | "note" | "skill" | "playbook" | "fact" | "storedcontext" | null) ?? "note",
            level: 0,
            parentIds: null,
            embedding: null,
            importance: 1,
            // Seeds are structural: always sticky, never TTL'd. Without this a
            // `note`-typed seed resolves to category `episodic` and silently
            // inherits the 30-day default TTL (queryCreateNode) — it would then
            // vanish from reads at expiry or be deleted by the history sweep
            // (rule:mandatory:intent hit exactly this, 2026-12-27).
            sticky: true,
            ttlDays: null,
            // AGENTS.md: source on ALL node creation. Seeds are curated bundled
            // content → "manual" (same bucket as skills/journal writes).
            source: "manual",
            metadata: seed.metadata ?? null,
          });
          created++;
        } catch (err) {
          errors++;
          memLog("warn", "init", "Failed to create seed node", { label: seed.label, error: err instanceof Error ? err.message : err });
        }
      }
    }
  }
  memLog("info", "init", "Seed nodes checked", { total: SEED_NODES.length, created, updated, errors, updatedLabels: updatedLabels.slice(0, 10) });
  if (updated > 0) {
    // Force ruleCache refresh on next system.transform
    memLog("info", "init", "Seed rules updated — ruleCache will refresh on next turn", { updatedLabels });
  }
}

async function initializeStore(directory: string, globalDbPath?: string): Promise<MemoryStore> {
  const rss = (): number => Math.round(process.memoryUsage().rss / 1024 / 1024);
  memLog("info", "init", "Creating memory store", { directory });
  const store = createSqliteMemoryStore(directory, globalDbPath);

  memLog("info", "init", "Migrating project DB to unified storage");
  const migrated = await store.migrateFromProjectDb();
  memLog("info", "init", "Project DB migration complete", { migrated });

  memLog("info", "init", "Ensuring seed nodes");
  await store.ensureSeed();
  await ensureSeedRules(store);

  // Vector search now uses sqlite-vec brute-force (vec_distance_cosine) directly
  // on memory_nodes.embedding_blob — no separate HNSW graph or JSON persistence.
  // Extension is loaded lazily per-DB in search (vecBruteSearch). No startup rebuild.
  memLog("info", "init", "Vector search: sqlite-vec brute-force (no HNSW rebuild)", { rssMB: rss() });

  return store;
}

async function ensureAssets(): Promise<void> {
  memLog("info", "init", "Ensuring models");
  await ensureModels();
  memLog("info", "init", "Ensuring agent files");
  await ensureAgentFiles().catch(() => { /* empty */ });
  memLog("info", "init", "Ensuring command files");
  await ensureCommandFiles().catch(() => { /* empty */ });
}

async function initializeConfig(directory: string, memConfig: MemConfig): Promise<void> {
  setLogLevel(memConfig.logLevel ?? "info");
  // NOTE: the five threshold keys (highContextThreshold, criticalContextThreshold,
  // maxInjectionTokens, coreInjectionTokens, autoCompressThreshold) used to be
  // pushed into plugin/state.ts here — but nothing ever read them (the setters
  // were a dead path; audit #10). They stay in the config schema so existing
  // user configs parse; the LIVE pressure thresholds are
  // adaptivePressure.warn/aggressive/criticalThreshold.
  setCacheConfig(memConfig.cacheSize, memConfig.cacheTTLHours);
}

function maybeStartManagement(store: MemoryStore, memConfig: MemConfig, directory: string, globalDbPath?: string): boolean {
  const mgmtConfig = memConfig.management;
  if (mgmtConfig?.enabled !== true) {
    memLog("info", "init", "Management server disabled", { enabled: mgmtConfig?.enabled });
    return false;
  }
  // Single server: Svelte UI + API. sveltePort wins over the legacy port key so
  // existing configs (port 8787 + sveltePort 8788) land on :8788 after the Alpine
  // app was removed; default 8788 keeps old configs without sveltePort working.
  const port = mgmtConfig.sveltePort ?? mgmtConfig.port ?? 8788;
  const svelteBuild = path.join(__dirname, "..", "..", "frontend", "build");
  const hasSvelteUi = fs.existsSync(svelteBuild) && fs.existsSync(path.join(svelteBuild, "index.html"));
  memLog("info", "init", "Starting management server", { port, directory, ui: hasSvelteUi ? "svelte" : "api-only" });
  try {
    startManagementServer(directory, {
      enabled: true,
      port,
      ...(hasSvelteUi ? { publicDir: svelteBuild } : {}),
    });
    memLog("info", "init", "startManagementServer returned");
  } catch (err) {
    memLog("error", "init", "startManagementServer threw", {
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    return false;
  }
  return true;
}

export async function createApplication(
  directory: string,
  globalDbPath?: string,
  options?: { deferBackground?: boolean },
): Promise<ApplicationContext> {
  const store = await initializeStore(directory, globalDbPath);

  memLog("info", "init", "Loading config");
  const memConfig = await loadMemConfig(directory);
  await initializeConfig(directory, memConfig);

  if (options?.deferBackground === true) {
    return { store, memConfig, managementStarted: false };
  }

  await ensureAssets();

  memLog("info", "init", "Cleaning up old middle-term captures");
  await cleanupMiddleTermCaptures(store).catch(() => { /* empty */ });

  const managementStarted = maybeStartManagement(store, memConfig, directory, globalDbPath);

  return { store, memConfig, managementStarted };
}

/**
 * Start the optional, heavy subsystems after the plugin's `setup()` returned.
 *
 * Model/asset provisioning, middle-term cleanup and the management server used
 * to run inside plugin initialization. OpenCode's background service must
 * become ready quickly — anything that blocks the boot path shows up as
 * "Background service is unresponsive" and a service restart loop.
 */
export function startApplicationBackground(ctx: ApplicationContext, directory: string): void {
  void (async () => {
    try {
      await ensureAssets();
      await cleanupMiddleTermCaptures(ctx.store).catch(() => { /* empty */ });
      maybeStartManagement(ctx.store, ctx.memConfig, directory);
    } catch (err) {
      memLog("error", "init", "Background application startup failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // Archive lifecycle sweep (runHistorySweep): the first run is the one-off
    // cleanup of accumulated zombie rows (expired chain nodes + dead registry
    // entries — 2026-12-26 audit), then every 24h. Logged, never fatal —
    // cleanup must not affect the session.
    const sweep = (): void => {
      void runHistorySweep(ctx.store).catch((err) =>
        memLog("error", "context-compress", "History sweep failed", { error: String(err) }),
      );
    };
    sweep();
    setInterval(sweep, HISTORY_SWEEP_INTERVAL_MS);
  })();
}

export function createAutoRetrieve(
  store: MemoryStore,
  memConfig: MemConfig,
  session?: SessionApi | undefined,
  currentSessionId?: { value: string } | undefined,
) {
  return memConfig?.autoRetrieve?.enabled
    ? createAutoRetrieveHook({
        store,
        config: memConfig,
        session,
        currentSessionId,
        log: (level: string, msg: string, data?: unknown) => memLog(level as "debug" | "info" | "warn" | "error", "auto-retrieve", msg, data as Record<string, unknown> | undefined),
      })
    : null;
}

export function scheduleBackgroundEmbeddings(store: MemoryStore): void {
  const rss = (): number => Math.round(process.memoryUsage().rss / 1024 / 1024);
  const MAX_EMBED_CONTENT_CHARS = 100_000;
  setTimeout(async () => {
    try {
      const nodes = await store.listNodes("all");
      const candidates = nodes.filter(n => !n.embedding);
      const skipTags = candidates.filter(n => (n.tags ?? []).some(t => t === "middle-term" || t === "storedcontext" || t === "history"));
      const skipOversized = candidates.filter(n => !skipTags.includes(n) && (n.content?.length ?? 0) > MAX_EMBED_CONTENT_CHARS);
      const withoutEmbeddings = candidates.filter(n => !skipTags.includes(n) && !skipOversized.includes(n));
      memLog("info", "embeddings", "Background embedding task started", {
        totalNodes: nodes.length,
        withoutEmbeddings: candidates.length,
        skipMiddleTerm: skipTags.length,
        skipOversized: skipOversized.length,
        toEmbed: withoutEmbeddings.length,
        rssMB: rss(),
      });
      if (withoutEmbeddings.length === 0) {
        memLog("info", "embeddings", "Background embedding task finished — nothing to do", { rssMB: rss() });
        return;
      }

      let embedded = 0;
      for (const node of withoutEmbeddings) {
        try {
          if (!node.content || node.content.trim().length < 10) continue;
          const { primary, segments } = await generateEmbeddingWithSegments(node.content);
          await store.updateNode(node.id, { embedding: primary, embeddingSegments: segments });
          embedded++;
          if (embedded % 10 === 0 || embedded === withoutEmbeddings.length) {
            memLog("info", "embeddings", "Background embedding progress", { embedded, total: withoutEmbeddings.length, rssMB: rss() });
          }
        } catch { /* ignore */ }
      }
      memLog("info", "embeddings", "Background embedding task finished", { embedded, total: withoutEmbeddings.length, rssMB: rss() });
    } catch (e) {
      memLog("error", "embeddings", "Background embedding task failed", { error: String(e), rssMB: rss() });
    }
  }, 1000);
}
