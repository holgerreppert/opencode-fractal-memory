import { describe, expect, test } from "bun:test";
import { createLoopGuardHandler, loopGuardRedirect } from "./loop-guard";
import type { MemConfig } from "../../infrastructure/config/config";
import type { PromptEvent, ToolAfterEvent } from "./types";

function makeConfig(overrides?: Partial<NonNullable<MemConfig["loopGuard"]>>): MemConfig {
  return {
    loopGuard: { enabled: true, threshold: 3, maxNudges: 1, ...overrides },
  } as MemConfig;
}

function failEvent(sessionID: string, tool: string, args: Record<string, unknown>): ToolAfterEvent {
  return {
    tool,
    sessionID,
    callID: "call-1",
    args,
    output: "command failed: exit code 1",
    metadata: { error: "exit code 1" },
  };
}

async function failNTimes(config: MemConfig, n: number, sessionID = "ses_1", tool = "shell", args: Record<string, unknown> = { command: "bun test" }): Promise<ToolAfterEvent> {
  const handler = createLoopGuardHandler(config);
  let last!: ToolAfterEvent;
  for (let i = 0; i < n; i++) {
    last = failEvent(sessionID, tool, args);
    await handler["tool.execute.after"]!(last);
  }
  return last;
}

describe("loop-guard", () => {
  test("does not nudge below the failure threshold", async () => {
    const event = await failNTimes(makeConfig(), 2);
    expect(event.output).toBe("command failed: exit code 1");
  });

  test("nudges on the threshold-th consecutive identical failure", async () => {
    const event = await failNTimes(makeConfig(), 3);
    expect(event.output).toContain("[memory-plugin:loop-guard]");
    expect(event.output).toContain("failed 3 times in a row");
    expect(event.output).toContain("command failed: exit code 1");
  });

  test("caps nudges at maxNudges per turn", async () => {
    const config = makeConfig();
    const handler = createLoopGuardHandler(config);
    const outputs: string[] = [];
    for (let i = 0; i < 6; i++) {
      const e = failEvent("ses_1", "shell", { command: "bun test" });
      await handler["tool.execute.after"](e);
      outputs.push(e.output);
    }
    // nudge fires exactly once (on the threshold-th failure), not again after
    const occurrences = outputs.join("\n").split("[memory-plugin:loop-guard]").length - 1;
    expect(occurrences).toBe(1);
    expect(outputs[2]).toContain("[memory-plugin:loop-guard]");
  });

  test("a success on the same call resets the failure streak", async () => {
    const config = makeConfig();
    const handler = createLoopGuardHandler(config);
    for (let i = 0; i < 2; i++) {
      await handler["tool.execute.after"]!(failEvent("ses_1", "shell", { command: "bun test" }));
    }
    // success with identical args clears the counter
    const ok: ToolAfterEvent = { tool: "shell", sessionID: "ses_1", callID: "c", args: { command: "bun test" }, output: "ok" };
    await handler["tool.execute.after"]!(ok);
    // two more failures — must NOT nudge yet (streak restarted at 0)
    const e1 = failEvent("ses_1", "shell", { command: "bun test" });
    await handler["tool.execute.after"](e1);
    const e2 = failEvent("ses_1", "shell", { command: "bun test" });
    await handler["tool.execute.after"](e2);
    expect(e2.output).toBe("command failed: exit code 1");
    // third failure after restart nudges
    const e3 = failEvent("ses_1", "shell", { command: "bun test" });
    await handler["tool.execute.after"](e3);
    expect(e3.output).toContain("[memory-plugin:loop-guard]");
  });

  test("different args are different signatures (no cross-nudge)", async () => {
    const config = makeConfig();
    const handler = createLoopGuardHandler(config);
    for (const command of ["bun test a", "bun test b", "bun test c"]) {
      const e = failEvent("ses_1", "shell", { command });
      await handler["tool.execute.after"](e);
      expect(e.output).toBe("command failed: exit code 1");
    }
  });

  test("state is per-session", async () => {
    const config = makeConfig();
    const handler = createLoopGuardHandler(config);
    for (let i = 0; i < 2; i++) {
      await handler["tool.execute.after"]!(failEvent("ses_1", "shell", { command: "x" }));
    }
    // ses_2 reaching threshold independently must not be blocked by ses_1's
    // nudge budget (state is per-session)
    let last!: ToolAfterEvent;
    for (let i = 0; i < 3; i++) {
      last = failEvent("ses_2", "shell", { command: "x" });
      await handler["tool.execute.after"](last);
    }
    expect(last.output).toContain("[memory-plugin:loop-guard]");
  });

  test("a new user prompt resets the guard (streak + nudge budget)", async () => {
    const config = makeConfig();
    const handler = createLoopGuardHandler(config);
    for (let i = 0; i < 3; i++) {
      await handler["tool.execute.after"]!(failEvent("ses_1", "shell", { command: "x" }));
    }
    const prompt: PromptEvent = { sessionID: "ses_1", message: {}, parts: [] };
    await handler.message!(prompt);
    // budget restored: threshold failures in the new turn nudge again
    const event = await (async () => {
      let last!: ToolAfterEvent;
      for (let i = 0; i < 3; i++) {
        last = failEvent("ses_1", "shell", { command: "x" });
        await handler["tool.execute.after"]!(last);
      }
      return last;
    })();
    expect(event.output).toContain("[memory-plugin:loop-guard]");
  });

  test("disabled config returns no hooks", () => {
    const handler = createLoopGuardHandler(makeConfig({ enabled: false }));
    expect(handler["tool.execute.after"]).toBeUndefined();
    expect(handler.message).toBeUndefined();
  });

  test("threshold is configurable", async () => {
    const event = await failNTimes(makeConfig({ threshold: 5 }), 5);
    expect(event.output).toContain("[memory-plugin:loop-guard]");
    expect(event.output).toContain("failed 5 times in a row");
  });

  test("nudge text is a redirect, not a stop instruction", () => {
    const text = loopGuardRedirect(3, "shell");
    expect(text).toContain("Change the approach");
    expect(text).not.toContain("stop the turn");
  });
});
