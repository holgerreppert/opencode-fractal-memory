// Tests for the archive-noise reduction (2026-12-17):
//   P1 — policy auto-archive at round-end (auto-archive.ts)
//   P2 — protected-content detection (protected.ts, checkpoint never flagged)
import { describe, test, expect, beforeEach } from "bun:test";
import { isProtectedMessage } from "./protected";
import { runAutoArchive } from "./auto-archive";
import { createSqliteMemoryStore } from "../../storage/sqlite";
import { forgetCompressSession } from "./state";
import type { MemoryStore } from "../../storage/sqlite";
import type { MemConfig } from "../../infrastructure/config/config";
import type { SessionApi } from "../../domain/ports/SessionApi";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function makeTestStore(): { store: MemoryStore; cleanup: () => void } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "auto-archive-"));
  const dbPath = path.join(tmp, "memory.db");
  const store = createSqliteMemoryStore(tmp, dbPath);
  return { store, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ } } };
}

describe("protected content detection (P2)", () => {
  test("flags the conversation checkpoint", () => {
    expect(isProtectedMessage("<conversation-checkpoint>Summary</conversation-checkpoint>")).toBe(true);
    expect(isProtectedMessage("Some text\n<conversation-checkpoint\n## Objective")).toBe(true);
    expect(isProtectedMessage("CONVERSATION-CHECKPOINT>")).toBe(true);
  });

  test("does not flag ordinary messages", () => {
    expect(isProtectedMessage("fix the login bug in auth.ts")).toBe(false);
    expect(isProtectedMessage("")).toBe(false);
    expect(isProtectedMessage("talking about how checkpoints work in general")).toBe(false);
  });
});

function makeConfig(overrides?: { autoArchive?: Partial<NonNullable<MemConfig["contextCompression"]>["autoArchive"]> }): MemConfig {
  return {
    contextCompression: {
      enabled: true,
      permission: "compress",
      maxHistoryNodesPerSession: 30,
      historyTtlDays: 30,
      nudgePressureThreshold: 0.6,
      notificationMode: "chat",
      autoArchive: {
        enabled: true,
        minTokens: 100, // low floor so test messages qualify
        keepRecent: 2,
        maxPerRun: 3,
        ...overrides?.autoArchive,
      },
    },
  } as unknown as MemConfig;
}

type FakeMsg = { id: string; role: string; parts: Array<{ type: string; text: string }> };

function makeClient(msgs: FakeMsg[]): SessionApi {
  return {
    messages: async () => msgs as never,
  } as unknown as SessionApi;
}

function bigText(word: string, n: number): string {
  return `${word} `.repeat(n);
}

describe("policy auto-archive (P1)", () => {
  beforeEach(() => {
    for (const s of ["ses_auto1", "ses_auto2", "ses_auto3", "ses_auto4"]) forgetCompressSession(s);
  });

  test("archives old big messages, keeps the recent tail", async () => {
    const { store, cleanup } = makeTestStore();
    try {
      const msgs: FakeMsg[] = [
        { id: "msg-old-1", role: "user", parts: [{ type: "text", text: bigText("alpha", 500) }] },
        { id: "msg-old-2", role: "assistant", parts: [{ type: "text", text: bigText("beta", 500) }] },
        { id: "msg-new-1", role: "user", parts: [{ type: "text", text: bigText("gamma", 500) }] },
        { id: "msg-new-2", role: "user", parts: [{ type: "text", text: "latest question" }] },
      ];
      const digest = await runAutoArchive(store, makeConfig(), "ses_auto1", makeClient(msgs));
      expect(digest).toContain("auto-archive: 2 msg");
      // recent tail (last 2) untouched — registry has exactly the 2 old entries
      const registry = await store.getNodeByLabel("project", "contexthistory:index:ses_auto1", true);
      expect(registry).not.toBeNull();
      const entries = (JSON.parse(registry!.content ?? "{}") as { entries: unknown[] }).entries;
      expect(entries).toHaveLength(2);
    } finally {
      cleanup();
    }
  });

  test("never archives protected checkpoint messages", async () => {
    const { store, cleanup } = makeTestStore();
    try {
      const msgs: FakeMsg[] = [
        { id: "msg-ckpt", role: "user", parts: [{ type: "text", text: `<conversation-checkpoint>${bigText("checkpoint", 500)}</conversation-checkpoint>` }] },
        { id: "msg-old", role: "user", parts: [{ type: "text", text: bigText("delta", 500) }] },
        { id: "msg-n1", role: "user", parts: [{ type: "text", text: "n1" }] },
        { id: "msg-n2", role: "user", parts: [{ type: "text", text: "n2" }] },
      ];
      const digest = await runAutoArchive(store, makeConfig(), "ses_auto2", makeClient(msgs));
      expect(digest).toContain("1 msg"); // only msg-old, not the checkpoint
      const state = (await import("./state")).getCompressState("ses_auto2");
      expect(state.blocks.has("msg-ckpt")).toBe(false);
      expect(state.blocks.has("msg-old")).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("no-op when disabled, when nothing crosses the floor, or without a client", async () => {
    const { store, cleanup } = makeTestStore();
    try {
      const msgs: FakeMsg[] = [
        { id: "msg-small", role: "user", parts: [{ type: "text", text: "tiny" }] },
        { id: "msg-n1", role: "user", parts: [{ type: "text", text: "n1" }] },
        { id: "msg-n2", role: "user", parts: [{ type: "text", text: "n2" }] },
      ];
      // below floor
      expect(await runAutoArchive(store, makeConfig(), "ses_auto3", makeClient(msgs))).toBe("");
      // disabled
      const off = makeConfig({ autoArchive: { enabled: false } });
      const big: FakeMsg[] = [
        { id: "msg-b", role: "user", parts: [{ type: "text", text: bigText("eps", 500) }] },
        { id: "msg-n1", role: "user", parts: [{ type: "text", text: "n1" }] },
        { id: "msg-n2", role: "user", parts: [{ type: "text", text: "n2" }] },
      ];
      expect(await runAutoArchive(store, off, "ses_auto3", makeClient(big))).toBe("");
      // no client
      expect(await runAutoArchive(store, makeConfig(), "ses_auto3", undefined)).toBe("");
    } finally {
      cleanup();
    }
  });

  test("respects maxPerRun cap", async () => {
    const { store, cleanup } = makeTestStore();
    try {
      const mk = (id: string): FakeMsg => ({ id, role: "user", parts: [{ type: "text", text: bigText(id, 500) }] });
      const msgs: FakeMsg[] = [mk("m1"), mk("m2"), mk("m3"), mk("m4"), mk("m5"), { id: "n1", role: "user", parts: [{ type: "text", text: "n1" }] }, { id: "n2", role: "user", parts: [{ type: "text", text: "n2" }] }];
      const digest = await runAutoArchive(store, makeConfig({ autoArchive: { maxPerRun: 2 } }), "ses_auto4", makeClient(msgs));
      expect(digest).toContain("2 msg");
      const state = (await import("./state")).getCompressState("ses_auto4");
      expect(state.blocks.size).toBe(2);
    } finally {
      cleanup();
    }
  });
});
