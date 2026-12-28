import { describe, expect, test, beforeEach } from "bun:test";
import { createInjectionDigestHandler } from "./injection-digest";
import { recordInjection, resetInjectionLedger, peekInjectionLedger } from "../../application/injection-visibility";
import type { MemConfig } from "../../infrastructure/config/config";
import type { MemoryStore } from "../../storage/sqlite";

function makeConfig(enabled: boolean): MemConfig {
  return { injectionVisibility: { enabled: true, markers: true, digest: enabled } } as MemConfig;
}

type InjectionData = Parameters<MemoryStore["logInjectionMetrics"]>[1];
type LoggedInjection = { sid: string; data: InjectionData };

function makeStore(record?: (sid: string, data: Record<string, unknown>) => void): MemoryStore {
  const store = {} as MemoryStore;
  store.logInjectionMetrics = async (sid: string, data: InjectionData) => {
    const logged = (store["logged"] as LoggedInjection[] | undefined) ?? [];
    logged.push({ sid, data });
    store["logged"] = logged;
    record?.(sid, data);
  };
  return store;
}

beforeEach(() => {
  resetInjectionLedger();
});

describe("createInjectionDigestHandler", () => {
  test("returns empty handler when digest disabled", () => {
    const handler = createInjectionDigestHandler(makeStore(), makeConfig(false), { value: "s1" });
    expect(Object.keys(handler)).toHaveLength(0);
  });

  test("injects digest synthetic message summarizing recorded injections", async () => {
    const handler = createInjectionDigestHandler(makeStore(), makeConfig(true), { value: "s1" });
    const transform = handler["messages"];
    expect(transform).toBeDefined();

    recordInjection(makeConfig(true), "compression", "100→20 chars");
    recordInjection(makeConfig(true), "seed-rules", "3 rule(s)");

    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "hi" }] },
        { role: "assistant", parts: [{ type: "text", text: "hello" }] },
      ],
    };

    await transform!({ sessionID: "ses_test", messages: output.messages });

    expect(output.messages).toHaveLength(3);
    const injected = output.messages[1]!;
    expect(injected.role).toBe("user");
    expect(injected.parts[0]?.text).toContain("[memory-plugin:digest]");
    expect(injected.parts[0]?.text).toContain("compression");
    expect(injected.parts[0]?.text).toContain("seed-rules");
    expect(peekInjectionLedger()).toHaveLength(0);
  });

  test("persists drained records to injection_metrics grouped per-feature", async () => {
    const logged: Array<{ sid: string; data: Record<string, unknown> }> = [];
    const store = makeStore((sid, data) => logged.push({ sid, data }));
    const handler = createInjectionDigestHandler(store, makeConfig(true), { value: "s1" });
    const transform = handler["messages"]!;

    recordInjection(makeConfig(true), "graph-context", "skeleton on a.ts");
    recordInjection(makeConfig(true), "graph-context", "skeleton on b.ts");
    recordInjection(makeConfig(true), "re-read-elimination", "cached src/c.ts");

    const output = { messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }] };
    await transform({ sessionID: "ses_test", messages: output.messages });

    const graph = logged.find(l => l.data.injectionMode === "graph-context");
    expect(graph).toBeDefined();
    expect(graph!.sid).toBe("s1");
    expect(graph!.data.injectedNodeCount).toBe(2);
    expect(graph!.data.injectedTokens).toBeGreaterThan(0);
    expect(logged.some(l => l.data.injectionMode === "re-read-elimination")).toBe(true);
    expect(peekInjectionLedger()).toHaveLength(0);
  });

  test("injects nothing when ledger empty", async () => {
    const handler = createInjectionDigestHandler(makeStore(), makeConfig(true), { value: "s1" });
    const transform = handler["messages"]!;
    const output = {
      messages: [
        { role: "user", parts: [{ type: "text", text: "hi" }] },
      ],
    };
    await transform({ sessionID: "ses_test", messages: output.messages });
    expect(output.messages).toHaveLength(1);
  });
});
