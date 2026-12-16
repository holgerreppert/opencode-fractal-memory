import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { runMigrations } from "./migrations";
import { insertInjectionMetrics, queryInjectionFeedbackByStrategy } from "./injection-events";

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
});
