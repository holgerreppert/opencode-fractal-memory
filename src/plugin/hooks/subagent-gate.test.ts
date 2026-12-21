import { describe, expect, test } from "bun:test";
import { createSubagentGate } from "./subagent-gate";

function sessionReturning(info: unknown) {
  return async (_input: { sessionID: string }) => info;
}

describe("createSubagentGate", () => {
  test("open (false) when no session.get is available", async () => {
    const gate = createSubagentGate({});
    expect(await gate("ses_x")).toBe(false);
  });

  test("open for empty sessionID", async () => {
    const gate = createSubagentGate({ sessionGet: sessionReturning({ parentID: "ses_p" }) });
    expect(await gate("")).toBe(false);
  });

  test("closed (true) when parentID is set", async () => {
    const gate = createSubagentGate({ sessionGet: sessionReturning({ parentID: "ses_p" }) });
    expect(await gate("ses_child")).toBe(true);
  });

  test("open for a primary session (no parentID)", async () => {
    const gate = createSubagentGate({ sessionGet: sessionReturning({}) });
    expect(await gate("ses_primary")).toBe(false);
  });

  test("forks are never gated even with parentID", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ parentID: "ses_p", fork: { sessionID: "ses_p", boundary: "x" } }),
    });
    expect(await gate("ses_fork")).toBe(false);
  });

  test("closed when agent mode is subagent (no parentID)", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ agent: "lfm3-test" }),
      agentGet: async () => ({ mode: "subagent" }),
    });
    expect(await gate("ses_agentonly")).toBe(true);
  });

  test("open when agent mode is not subagent", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ agent: "build" }),
      agentGet: async () => ({ mode: "primary" }),
    });
    expect(await gate("ses_build")).toBe(false);
  });

  test("fail-open when session lookup throws", async () => {
    const gate = createSubagentGate({
      sessionGet: async () => {
        throw new Error("boom");
      },
    });
    expect(await gate("ses_err")).toBe(false);
  });

  test("fail-open when agent lookup throws but parentID decides", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ parentID: "ses_p", agent: "a" }),
      agentGet: async () => {
        throw new Error("boom");
      },
    });
    expect(await gate("ses_child2")).toBe(true);
  });

  test("result is cached per session (one lookup only)", async () => {
    let calls = 0;
    const gate = createSubagentGate({
      sessionGet: async () => {
        calls++;
        return { parentID: "ses_p" };
      },
    });
    expect(await gate("ses_c")).toBe(true);
    expect(await gate("ses_c")).toBe(true);
    expect(calls).toBe(1);
  });
});
