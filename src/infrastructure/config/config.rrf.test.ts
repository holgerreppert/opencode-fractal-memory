import { describe, expect, test } from "bun:test";
import { MemConfigSchema } from "./config";
import { DEFAULT_RRF_K } from "../../application/ranking/pipeline";

describe("ranking.rrfK (RRF-vs-weighted A/B — shipped default rrfK=60)", () => {
  test("absent ranking block → undefined (no ranking key at all)", () => {
    const parsed = MemConfigSchema.parse({});
    expect(parsed.ranking).toBeUndefined();
  });

  test("ranking block without rrfK → defaults to DEFAULT_RRF_K (60)", () => {
    const parsed = MemConfigSchema.parse({ ranking: {} });
    expect(parsed.ranking?.rrfK).toBe(DEFAULT_RRF_K);
    expect(parsed.ranking?.rrfK).toBe(60);
  });

  test("explicit rrfK survives parse as an integer ≥ 0", () => {
    const parsed = MemConfigSchema.parse({ ranking: { rrfK: 40 } });
    expect(parsed.ranking?.rrfK).toBe(40);
  });

  test("rrfK = 0 is valid — explicit linear-model opt-out", () => {
    const parsed = MemConfigSchema.parse({ ranking: { rrfK: 0 } });
    expect(parsed.ranking?.rrfK).toBe(0);
  });

  test("negative rrfK is rejected", () => {
    expect(() => MemConfigSchema.parse({ ranking: { rrfK: -1 } })).toThrow();
  });

  test("fractional rrfK is rejected (int only)", () => {
    expect(() => MemConfigSchema.parse({ ranking: { rrfK: 2.5 } })).toThrow();
  });

  test("rrfK > 1000 is rejected", () => {
    expect(() => MemConfigSchema.parse({ ranking: { rrfK: 1001 } })).toThrow();
  });

  test("existing ranking fields still parse alongside rrfK", () => {
    const parsed = MemConfigSchema.parse({
      ranking: {
        rrfK: 40,
        featureWeights: { semantic: 0.5, bm25: 0.25 },
        gate: { minScore: 0.3, deltaThreshold: 0.15 },
      },
    });
    expect(parsed.ranking?.rrfK).toBe(40);
    expect(parsed.ranking?.featureWeights?.semantic).toBe(0.5);
    expect(parsed.ranking?.gate?.minScore).toBe(0.3);
    // unparsed weight fields keep their defaults
    expect(parsed.ranking?.featureWeights?.intent).toBe(0);
  });
});
