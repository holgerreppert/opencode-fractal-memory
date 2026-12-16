import { describe, expect, test } from "bun:test";
import { inferTaskOutcome, stampSessionOutcome } from "./outcome-grounding";
import type { MemoryStore } from "../storage/sqlite";

describe("inferTaskOutcome", () => {
  test("returns null without stats or without tool calls", () => {
    expect(inferTaskOutcome(null)).toBeNull();
    expect(inferTaskOutcome({ totalToolCalls: 0, failedTools: 0 })).toBeNull();
  });

  test("zero failures means success", () => {
    expect(inferTaskOutcome({ totalToolCalls: 10, failedTools: 0 })).toBe("success");
  });

  test("half or more failures means failed", () => {
    expect(inferTaskOutcome({ totalToolCalls: 10, failedTools: 5 })).toBe("failed");
    expect(inferTaskOutcome({ totalToolCalls: 10, failedTools: 8 })).toBe("failed");
  });

  test("some but under half failures means partial", () => {
    expect(inferTaskOutcome({ totalToolCalls: 10, failedTools: 1 })).toBe("partial");
    expect(inferTaskOutcome({ totalToolCalls: 10, failedTools: 4 })).toBe("partial");
  });
});

describe("stampSessionOutcome", () => {
  test("stamps the inferred outcome onto unmarked rows", async () => {
    const stamped: Array<{ sessionId: string; outcome: string }> = [];
    const store = {
      getSessionStats: async () => ({ totalToolCalls: 4, failedTools: 0 }),
      stampTaskOutcome: async (sessionId: string, outcome: "success" | "partial" | "failed") => {
        stamped.push({ sessionId, outcome });
        return 3;
      },
    } as unknown as MemoryStore;
    const outcome = await stampSessionOutcome(store, "ses_1");
    expect(outcome).toBe("success");
    expect(stamped).toEqual([{ sessionId: "ses_1", outcome: "success" }]);
  });

  test("skips stamping when there is no signal", async () => {
    const store = {
      getSessionStats: async () => null,
      stampTaskOutcome: async () => 99,
    } as unknown as MemoryStore;
    expect(await stampSessionOutcome(store, "ses_2")).toBeNull();
  });

  test("skips silently on stores without the capability (partial mocks)", async () => {
    const store = {} as unknown as MemoryStore;
    expect(await stampSessionOutcome(store, "ses_3")).toBeNull();
  });

  test("never throws — failures log and return null", async () => {
    const store = {
      getSessionStats: async () => { throw new Error("db gone"); },
      stampTaskOutcome: async () => 1,
    } as unknown as MemoryStore;
    expect(await stampSessionOutcome(store, "ses_4")).toBeNull();
  });
});
