import { describe, expect, test } from "bun:test";
import { createSubagentGate } from "./subagent-gate";

function sessionReturning(info: unknown) {
  return async (_input: { sessionID: string }) => info;
}

describe("createSubagentGate", () => {
  test("open (gated:false) when no session.get is available", async () => {
    const gate = createSubagentGate({});
    expect(await gate("ses_x")).toEqual({ gated: false, exempt: false });
  });

  test("open for empty sessionID", async () => {
    const gate = createSubagentGate({ sessionGet: sessionReturning({ parentID: "ses_p" }) });
    expect((await gate("")).gated).toBe(false);
  });

  test("closed (gated:true) when parentID is set", async () => {
    const gate = createSubagentGate({ sessionGet: sessionReturning({ parentID: "ses_p" }) });
    expect(await gate("ses_child")).toEqual({ gated: true, exempt: false });
  });

  test("open for a primary session (no parentID)", async () => {
    const gate = createSubagentGate({ sessionGet: sessionReturning({}) });
    expect((await gate("ses_primary")).gated).toBe(false);
  });

  test("forks are never gated even with parentID", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ parentID: "ses_p", fork: { sessionID: "ses_p", boundary: "x" } }),
    });
    expect((await gate("ses_fork")).gated).toBe(false);
  });

  test("closed when agent mode is subagent (no parentID)", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ agent: "lfm3-test" }),
      agentGet: async () => ({ mode: "subagent" }),
    });
    expect((await gate("ses_agentonly")).gated).toBe(true);
  });

  test("open when agent mode is not subagent", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ agent: "build" }),
      agentGet: async () => ({ mode: "primary" }),
    });
    expect((await gate("ses_build")).gated).toBe(false);
  });

  test("fail-open when session lookup throws", async () => {
    const gate = createSubagentGate({
      sessionGet: async () => {
        throw new Error("boom");
      },
    });
    expect(await gate("ses_err")).toEqual({ gated: false, exempt: false });
  });

  test("fail-open when agent lookup throws but parentID decides", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ parentID: "ses_p", agent: "a" }),
      agentGet: async () => {
        throw new Error("boom");
      },
    });
    expect((await gate("ses_child2")).gated).toBe(true);
  });

  test("result is cached per session (one lookup only)", async () => {
    let calls = 0;
    const gate = createSubagentGate({
      sessionGet: async () => {
        calls++;
        return { parentID: "ses_p" };
      },
    });
    expect((await gate("ses_c")).gated).toBe(true);
    expect((await gate("ses_c")).gated).toBe(true);
    expect(calls).toBe(1);
  });

  test("exempt agent stays gated for injections but keeps tools", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ parentID: "ses_p", agent: "qwen-memory" }),
      exemptAgents: ["qwen-memory"],
    });
    expect(await gate("ses_exempt")).toEqual({ gated: true, exempt: true });
  });

  test("exemption applies to the mode==='subagent' fallback too", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ agent: "qwen-memory" }),
      agentGet: async () => ({ mode: "subagent" }),
      exemptAgents: ["qwen-memory"],
    });
    expect(await gate("ses_exempt2")).toEqual({ gated: true, exempt: true });
  });

  test("non-exempt agent is neither exempt when another agent is listed", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ parentID: "ses_p", agent: "lfm3-test" }),
      exemptAgents: ["qwen-memory"],
    });
    expect(await gate("ses_other")).toEqual({ gated: true, exempt: false });
  });

  test("exemption needs an agent name — parentID-only session stays fully gated", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ parentID: "ses_p" }),
      exemptAgents: ["qwen-memory"],
    });
    expect(await gate("ses_noagent")).toEqual({ gated: true, exempt: false });
  });

  test("exempt flag is never set on an ungated session", async () => {
    const gate = createSubagentGate({
      sessionGet: sessionReturning({ agent: "qwen-memory" }),
      agentGet: async () => ({ mode: "primary" }),
      exemptAgents: ["qwen-memory"],
    });
    expect(await gate("ses_primary2")).toEqual({ gated: false, exempt: false });
  });
});
