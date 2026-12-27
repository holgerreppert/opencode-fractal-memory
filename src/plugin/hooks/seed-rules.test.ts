import { describe, test, expect } from "bun:test";
import type { MemConfig } from "../../infrastructure/config/config";
import type { MemoryStore } from "../../storage/sqlite";
import { createSeedRulesHandler } from "./seed-rules";
import { markIntentNudgePending, consumeIntentNudge } from "../../application/intent-nudge";

function makeHandler() {
  // Pre-filled cache + dirty=false → the handler never touches the store.
  const ruleCache = new Map<string, { content: string; type: string }>([
    ["rule:mandatory:memory", { content: "memory rules", type: "mandatory" }],
  ]);
  const handler = createSeedRulesHandler(
    {} as unknown as MemoryStore,
    {} as MemConfig,
    ruleCache,
    { value: false },
    new Map<string, boolean>(),
  );
  return handler;
}

const nudgeText = "REQUIRED: you wrote no intent: line";

describe("missing-intent nudge injection", () => {
  test("pushes the nudge once, at the recency end, then stops", async () => {
    const handler = makeHandler();
    markIntentNudgePending("ses_r1");

    const first = { sessionID: "ses_r1", system: ["base"] };
    await handler["system"]!(first);
    // base rules (mutated in place) + nudge + decision tree
    expect(first.system.length).toBe(3);
    expect(first.system[1]).toContain(nudgeText);
    expect(first.system[1]).toContain('type="mandatory"');
    expect(first.system[2]).toContain("Tool Decision Guide");

    // one-shot: the next transform no longer carries the nudge
    const second = { sessionID: "ses_r1", system: ["base"] };
    await handler["system"]!(second);
    expect(second.system.some(s => s.includes(nudgeText))).toBe(false);
    expect(second.system[second.system.length - 1]).toContain("Tool Decision Guide");
  });

  test("no nudge when nothing was marked", async () => {
    const handler = makeHandler();
    consumeIntentNudge("ses_r2"); // start clean
    const ev = { sessionID: "ses_r2", system: ["base"] };
    await handler["system"]!(ev);
    expect(ev.system.some(s => s.includes(nudgeText))).toBe(false);
    expect(ev.system[ev.system.length - 1]).toContain("Tool Decision Guide");
  });

  test("a pending nudge survives an injection-lock skip", async () => {
    const handler = makeHandler();
    markIntentNudgePending("ses_r3");
    const lock = new Map<string, boolean>([["ses_r3", true]]);
    const handler2 = createSeedRulesHandler(
      {} as unknown as MemoryStore,
      {} as MemConfig,
      new Map<string, { content: string; type: string }>(),
      { value: false },
      lock,
    );
    const blocked = { sessionID: "ses_r3", system: ["base"] };
    await handler2["system"]!(blocked);
    expect(blocked.system.length).toBe(1); // early return, nothing pushed

    // lock released by the owner → the nudge still fires exactly once
    lock.delete("ses_r3");
    const after = { sessionID: "ses_r3", system: ["base"] };
    await handler["system"]!(after);
    expect(after.system.some(s => s.includes(nudgeText))).toBe(true);
    expect(consumeIntentNudge("ses_r3")).toBe(false);
  });
});
