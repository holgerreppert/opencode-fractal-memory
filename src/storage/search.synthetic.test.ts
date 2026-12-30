import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createSqliteMemoryStore } from "../storage/sqlite";
import type { MemoryStore, MemoryNode } from "../storage/types";
import { CATEGORY_LABELS } from "../../scripts/benchmark/datasets/synthetic";

const DB_DIR = path.resolve(__dirname, "../../tests/dbs/synthetic-seeded");
const DB_PATH = path.join(DB_DIR, "memory.db");
const QA_PATH = path.join(DB_DIR, "qa-embeddings.json");
const KS = [3, 5, 10];

type QaEmbeddingEntry = {
  question: string;
  evidence: string[];
  category: number;
  embedding: number[];
};

type CategoryMetrics = {
  count: number;
  hitRate: number;
  recall: number;
  precision: number;
  mrr: number;
};

function computeMetrics(
  evidenceLabels: Set<string>,
  retrieved: Array<{ node: MemoryNode; score: number }>,
  K: number,
): { hitRate: number; recall: number; precision: number; mrr: number } {
  const topK = retrieved.slice(0, K);
  const hits = topK.filter(r => r.node.label && evidenceLabels.has(r.node.label));
  const firstRelevant = topK.findIndex(r => r.node.label && evidenceLabels.has(r.node.label));

  const hitRate = hits.length > 0 ? 1 : 0;
  const precision = K > 0 ? hits.length / K : 0;
  const recall = evidenceLabels.size > 0 ? hits.length / evidenceLabels.size : 0;
  const mrr = firstRelevant >= 0 ? 1 / (firstRelevant + 1) : 0;

  return { hitRate, recall, precision, mrr };
}

function formatPct(v: number): string {
  return (v * 100).toFixed(1);
}

describe("Synthetic retrieval quality", () => {
  const hasDb = fs.existsSync(DB_PATH) && fs.existsSync(QA_PATH);

  test("pre-seeded database exists", () => {
    if (!hasDb) {
      console.warn(`\n  Pre-seeded database not found at ${DB_PATH}`);
      console.warn(`  Run: bun run scripts/seed-synthetic-db.ts`);
    }
    expect(hasDb).toBe(true);
  });

  if (!hasDb) return;

  let store: MemoryStore;
  let qaEntries: QaEmbeddingEntry[];
  let totalQAs: number;
  let byCategory: Map<number, { entries: QaEmbeddingEntry[]; label: string }>;

  test("load pre-seeded database and QA embeddings", async () => {
    store = createSqliteMemoryStore(DB_DIR, DB_PATH);

    const raw = JSON.parse(fs.readFileSync(QA_PATH, "utf-8"));
    qaEntries = raw as QaEmbeddingEntry[];
    totalQAs = qaEntries.length;

    byCategory = new Map();
    for (const entry of qaEntries) {
      const cat = entry.category;
      if (!byCategory.has(cat)) {
        byCategory.set(cat, { entries: [], label: CATEGORY_LABELS[cat] ?? `cat_${cat}` });
      }
      byCategory.get(cat)!.entries.push(entry);
    }

    console.log(`\n  Database: ${DB_PATH}`);
    console.log(`  Total QA pairs: ${totalQAs}`);
    console.log(`  Categories: ${[...byCategory.entries()].map(([k, v]) => `${v.label}=${v.entries.length}`).join(", ")}\n`);
  });

  test("run retrieval and compute metrics", async () => {
    const results = new Map<number, Map<number, CategoryMetrics>>();

    for (const [cat, info] of byCategory) {
      const byK = new Map<number, { hitRates: number[]; recalls: number[]; precisions: number[]; mrrs: number[] }>();
      for (const k of KS) {
        byK.set(k, { hitRates: [], recalls: [], precisions: [], mrrs: [] });
      }

      let done = 0;
      for (const entry of info.entries) {
        const evidenceLabels = new Set(entry.evidence);
        if (evidenceLabels.size === 0 && entry.category !== 6) continue;
        // Empty-evidence entries (adversarial, cat 6) score deterministic zeros —
        // computeMetrics can never hit against an empty set, so skip the search.
        const retrieved = evidenceLabels.size > 0
          ? await store.searchByEmbedding(entry.embedding, 10, {
              scope: "all",
              queryText: entry.question,
              rerank: true,
              rerankMode: "keyword",
              temporalHops: 2,
            })
          : [];

        for (const k of KS) {
          const metrics = computeMetrics(evidenceLabels, retrieved, k);
          const acc = byK.get(k)!;
          acc.hitRates.push(metrics.hitRate);
          acc.recalls.push(metrics.recall);
          acc.precisions.push(metrics.precision);
          acc.mrrs.push(metrics.mrr);
        }

        done++;
        if (done % 25 === 0) {
          console.log(`    ${info.label}: ${done}/${info.entries.length}...`);
        }
      }

      const catResults = new Map<number, CategoryMetrics>();
      for (const k of KS) {
        const acc = byK.get(k)!;
        const n = acc.hitRates.length;
        catResults.set(k, {
          count: n,
          hitRate: n > 0 ? acc.hitRates.reduce((a, b) => a + b, 0) / n : 0,
          recall: n > 0 ? acc.recalls.reduce((a, b) => a + b, 0) / n : 0,
          precision: n > 0 ? acc.precisions.reduce((a, b) => a + b, 0) / n : 0,
          mrr: n > 0 ? acc.mrrs.reduce((a, b) => a + b, 0) / n : 0,
        });
      }
      results.set(cat, catResults);
    }

    const header = `${"Category".padEnd(16)} | K | HitRate  | Recall   | Prec.    | MRR`;
    const sep = `-`.repeat(header.length);
    console.log(`  ${sep}`);
    console.log(`  ${header}`);
    console.log(`  ${sep}`);
    for (const [cat, byK] of results) {
      const label = CATEGORY_LABELS[cat] ?? `cat_${cat}`;
      for (const k of KS) {
        const m = byK.get(k)!;
        const line = `${label.padEnd(16)} | ${k} | ${formatPct(m.hitRate).padStart(5)}%  | ${formatPct(m.recall).padStart(5)}%  | ${formatPct(m.precision).padStart(5)}%  | ${formatPct(m.mrr).padStart(5)}%`;
        console.log(`  ${line}`);
      }
    }
    console.log(`  ${sep}\n`);

    for (const cat of results.keys()) {
      const catRes = results.get(cat)!;
      expect(catRes.has(3)).toBe(true);
    }

    expect(results.size).toBeGreaterThanOrEqual(5);
    // All six categories present, including adversarial (empty evidence → zeros by design).
    for (const cat of [1, 2, 3, 4, 5, 6]) {
      expect(results.has(cat)).toBe(true);
      expect(results.get(cat)!.get(10)!.count).toBeGreaterThan(0);
    }

    // Regression floor: since 2026-08-03 (scope isolation) this eval silently searched
    // only the 2 global nodes (fixture is 80/82 project scope) and scored 0.0% everywhere
    // while still passing structure-only assertions. Floors on the well-behaved categories
    // (actuals: direct 88.9%, paraphrase 85.7%, hard_negative 92.0% HR@10) catch a repeat.
    // temporal (23.8%) excluded — weak but non-zero, floors would be flaky.
    expect(results.get(1)!.get(10)!.hitRate).toBeGreaterThanOrEqual(0.5);
    expect(results.get(2)!.get(10)!.hitRate).toBeGreaterThanOrEqual(0.5);
    expect(results.get(4)!.get(10)!.hitRate).toBeGreaterThanOrEqual(0.5);
    // Adversarial = unanswerable distractor queries, all with empty evidence →
    // guaranteed 0.0 by construction. A nonzero value means those QA entries gained
    // evidence labels and the category semantics changed — reclassify, don't floor.
    expect(results.get(6)!.get(10)!.hitRate).toBe(0);
  });
});
