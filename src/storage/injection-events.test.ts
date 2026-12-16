import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { runMigrations } from "./migrations";
import { insertInjectionMetrics, queryInjectionFeedbackByStrategy, stampTaskOutcome } from "./injection-events";

function setup(): Database {
  const db = new Database(":memory:");
  runMigrations(db);
  return db;
}

async function insertMetric(db: Database, sessionId: string, strategy: string | undefined): Promise<void> {
  await insertInjectionMetrics(db, sessionId, {
    injectedNodeCount: 1,
    injectedTokens: 100,
    injectionMode: "auto_retrieve",
    ...(strategy !== undefined ? { rerankStrategy: strategy } : {}),
  });
}

describe("queryInjectionFeedbackByStrategy", () => {
  test("groups counts and feedback sums by rerank_strategy", async () => {
    const db = setup();
    await insertMetric(db, "s1", "drilldown");
    await insertMetric(db, "s2", "drilldown");
    await insertMetric(db, "s3", "cross-encoder");
    db.run(
      "UPDATE injection_metrics SET injection_upvotes = 2, injection_downvotes = 1 WHERE session_id = 's1'"
    );

    const stats = queryInjectionFeedbackByStrategy(db);
    const drilldown = stats.find(s => s.strategy === "drilldown");
    const crossEncoder = stats.find(s => s.strategy === "cross-encoder");
    expect(drilldown).toBeDefined();
    expect(drilldown!.count).toBe(2);
    expect(drilldown!.upvotes).toBe(2);
    expect(drilldown!.downvotes).toBe(1);
    expect(crossEncoder).toBeDefined();
    expect(crossEncoder!.count).toBe(1);
    expect(crossEncoder!.upvotes).toBe(0);
    // Sorted by count DESC — drilldown (2) first.
    expect(stats[0]!.strategy).toBe("drilldown");
  });

  test("NULL rerank_strategy rows are grouped as (unrecorded), not dropped", async () => {
    const db = setup();
    await insertMetric(db, "s1", undefined);
    await insertMetric(db, "s2", undefined);
    await insertMetric(db, "s3", "keyword");

    const stats = queryInjectionFeedbackByStrategy(db);
    const unrecorded = stats.find(s => s.strategy === "(unrecorded)");
    expect(unrecorded).toBeDefined();
    expect(unrecorded!.count).toBe(2);
    expect(stats).toHaveLength(2);
  });

  test("returns empty array on a database without injection_metrics", () => {
    const db = new Database(":memory:");
    expect(queryInjectionFeedbackByStrategy(db)).toEqual([]);
  });

  test("includes task_outcome success/failure counts per strategy", async () => {
    const db = setup();
    await insertMetric(db, "s1", "drilldown");
    await insertMetric(db, "s2", "drilldown");
    await insertMetric(db, "s3", "drilldown");
    db.run("UPDATE injection_metrics SET task_outcome = 'success' WHERE session_id = 's1'");
    db.run("UPDATE injection_metrics SET task_outcome = 'failed' WHERE session_id = 's2'");

    const drilldown = queryInjectionFeedbackByStrategy(db).find(s => s.strategy === "drilldown")!;
    expect(drilldown.successes).toBe(1);
    expect(drilldown.failures).toBe(1);
    expect(drilldown.count).toBe(3);
  });
});

describe("stampTaskOutcome", () => {
  test("stamps only rows without an outcome, returns the count", async () => {
    const db = setup();
    await insertMetric(db, "s1", "drilldown");
    await insertMetric(db, "s2", "drilldown");
    // s2 already has a manual verdict — must not be overwritten.
    db.run("UPDATE injection_metrics SET task_outcome = 'partial' WHERE session_id = 's2'");

    const stamped = await stampTaskOutcome(db, "s1", "success");
    expect(stamped).toBe(1);
    const rows = db.query("SELECT session_id, task_outcome FROM injection_metrics ORDER BY session_id").all() as Array<{ session_id: string; task_outcome: string | null }>;
    expect(rows.find(r => r.session_id === "s1")!.task_outcome).toBe("success");
    expect(rows.find(r => r.session_id === "s2")!.task_outcome).toBe("partial");

    // Re-stamping is a no-op (idempotent).
    expect(await stampTaskOutcome(db, "s1", "failed")).toBe(0);
    expect(rows.find(r => r.session_id === "s1")!.task_outcome).toBe("success");
  });

  test("returns 0 for a session with no injection rows", async () => {
    const db = setup();
    expect(await stampTaskOutcome(db, "nope", "success")).toBe(0);
  });
});
