import { describe, expect, test } from "bun:test";
import { unionCandidates, resolveOrdered } from "./phase4";
import { rerankCandidates } from "./rerankers";
import type { Candidate } from "./scoring";
import type { RerankDeps } from "./rerankers";

function makeDeps(kRerank?: number): RerankDeps {
  return {
    ollama: { enabled: false, baseUrl: "", model: "", mode: "binary", strategy: "llm" },
    llmJudgeEnabled: false,
    ...(kRerank !== undefined ? { kRerank } : {}),
    log: () => {},
  };
}

function cand(id: string, importance: number, content: string, type = "fact"): Candidate {
  return {
    id,
    label: id,
    content,
    importance,
    confidence: 0.5,
    usefulnessScore: 0,
    accessCount: 0,
    updatedAt: null,
    type,
    level: 1,
  };
}

describe("unionCandidates (Phase 4 ⑥⑦ wide-retrieve union)", () => {
  test("dedupes by id, parsed candidates first", () => {
    const a = cand("n1", 0.5, "alpha");
    const b = cand("n2", 0.5, "beta");
    const extra = cand("n1", 0.9, "alpha (dup)");
    const c = cand("n3", 0.5, "gamma");
    expect(unionCandidates([a, b], [extra, c])).toEqual([a, b, c]);
  });
});

describe("resolveOrdered (Phase 4 ⑥⑦ pre-gate skip rule + kRerank cap)", () => {
  test("decisive pre-gate (gap >= 0.15) skips the rerank entirely", async () => {
    // n1 scores 0.7*0.9=0.63, n2 scores 0.7*0.1=0.07 -> gap 0.56 >= 0.15
    // fact threshold 0.4: only n1 above; not blocked, decisive -> no rerank.
    const deps = makeDeps(1); // kRerank=1 would cap the rerank to 1 if it ran
    const candidates = [cand("n1", 0.9, "alpha"), cand("n2", 0.1, "beta")];
    const ordered = await resolveOrdered(deps, "query", candidates);
    expect(ordered).toHaveLength(2); // rerank skipped -> full set returned
  });

  test("blocked pre-gate (selected=0) skips the rerank entirely", async () => {
    // both below the fact threshold 0.4 -> blocked; no rerank even though kRerank=1
    const deps = makeDeps(1);
    const candidates = [cand("n1", 0.1, "alpha"), cand("n2", 0.1, "beta")];
    const ordered = await resolveOrdered(deps, "query", candidates);
    expect(ordered).toHaveLength(2); // rerank skipped -> full set returned (gate will filter)
  });

  test("uncertain pre-gate reranks only the top kRerank", async () => {
    // three equal facts -> all above threshold, gap 0 < 0.15 -> uncertain
    const deps = makeDeps(1); // kRerank=1 -> only top 1 reranked
    const candidates = [cand("n1", 0.6, "a"), cand("n2", 0.6, "b"), cand("n3", 0.6, "c")];
    const ordered = await resolveOrdered(deps, "query", candidates);
    expect(ordered.length).toBeLessThanOrEqual(1);
  });
});

describe("rerankCandidates pre-truncation (Phase 4 ⑥⑦)", () => {
  test("caps candidate content at 500 chars", async () => {
    const deps: RerankDeps = {
      ollama: { enabled: false, baseUrl: "", model: "", mode: "binary", strategy: "llm" },
      llmJudgeEnabled: false,
      log: () => {},
    };
    const c = cand("n1", 0.5, "x".repeat(600));
    const ordered = await rerankCandidates(deps, "query", [c]);
    expect(ordered.length).toBe(1);
    expect(ordered[0]!.content.length).toBeLessThanOrEqual(500);
  });
});
