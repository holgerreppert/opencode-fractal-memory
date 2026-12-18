import { describe, expect, test, beforeEach } from "bun:test";
import { scoreCacheKey, getCachedScore, setCachedScore, clearScoreCache, scoreCacheSize } from "./score-cache";

describe("cross-encoder score cache (cost discipline 2026-12-18)", () => {
  beforeEach(() => clearScoreCache());

  test("key is deterministic and sensitive to query and doc text", () => {
    expect(scoreCacheKey("q", "doc")).toBe(scoreCacheKey("q", "doc"));
    expect(scoreCacheKey("q", "doc")).not.toBe(scoreCacheKey("q", "doc2"));
    expect(scoreCacheKey("q", "doc")).not.toBe(scoreCacheKey("q2", "doc"));
  });

  test("set/get round-trips distinct pairs without collision", () => {
    setCachedScore(scoreCacheKey("query one", "content a"), 0.91);
    setCachedScore(scoreCacheKey("query two", "content b"), 0.13);
    expect(getCachedScore(scoreCacheKey("query one", "content a"))).toBe(0.91);
    expect(getCachedScore(scoreCacheKey("query two", "content b"))).toBe(0.13);
    expect(getCachedScore(scoreCacheKey("query three", "content c"))).toBeUndefined();
  });

  test("a zero score is a hit, not a miss", () => {
    setCachedScore(scoreCacheKey("q", "d"), 0);
    expect(getCachedScore(scoreCacheKey("q", "d"))).toBe(0);
  });

  test("overwriting a key replaces the score", () => {
    const key = scoreCacheKey("q", "d");
    setCachedScore(key, 0.4);
    setCachedScore(key, 0.6);
    expect(getCachedScore(key)).toBe(0.6);
    expect(scoreCacheSize()).toBe(1);
  });

  test("LRU eviction keeps the cache at or below the cap", () => {
    for (let i = 0; i < 20_100; i++) setCachedScore(`k${i}`, i);
    expect(scoreCacheSize()).toBeLessThanOrEqual(20_000);
    expect(getCachedScore("k0")).toBeUndefined(); // oldest evicted
    expect(getCachedScore("k20099")).toBe(20_099); // newest survives
  });
});
