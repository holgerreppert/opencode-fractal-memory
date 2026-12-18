import { describe, expect, test } from "bun:test";
import { allFlaggedCandidate } from "./candidate";
import { messageTokens, type SizableMessage } from "./message-size";

// The shared predicate is the ALIGNMENT CONTRACT between the digest's flag
// list and archivecontext's allFlagged bulk selection: anything the digest
// flags must be pickable by the tool, and anything the tool skips must not
// be flagged. Every exclusion here was a real divergence class observed in
// the 2026-12-18 nudge loop.

function msg(parts: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): SizableMessage {
  return { id: "msg-1", role: "assistant", parts, ...extra } as SizableMessage;
}

const BIG = "analysis line ".repeat(400); // ≈ 600+ tok under both estimators

describe("allFlaggedCandidate", () => {
  test("returns a candidate for a plain big assistant message", () => {
    const cand = allFlaggedCandidate(msg([{ type: "text", text: BIG }]));
    expect(cand).not.toBeNull();
    expect(cand!.id).toBe("msg-1");
    expect(cand!.tokens).toBe(messageTokens(msg([{ type: "text", text: BIG }])));
    expect(cand!.text).toContain("analysis line");
  });

  test("rejects messages without an id and non user/assistant roles", () => {
    expect(allFlaggedCandidate({ role: "assistant", parts: [{ type: "text", text: BIG }] } as SizableMessage)).toBeNull();
    expect(allFlaggedCandidate(msg([{ type: "text", text: BIG }], { role: "system" }))).toBeNull();
  });

  test("rejects text-less messages (no extractable payload in any part)", () => {
    // Real provider tokens can make this message big, but the tool can never
    // archive a message it has no text for — flagging it re-fires forever.
    expect(allFlaggedCandidate(msg([{ type: "tool", state: {} }], { tokens: { output: 9000 } }))).toBeNull();
    expect(allFlaggedCandidate(msg([]))).toBeNull();
  });

  test("rejects protected content even when the marker is in a LATER part", () => {
    // The digest used to check only the FIRST text part — a checkpoint
    // appended after a benign intro was flagged while the tool (joining all
    // parts) skipped it. Permanent flag → the 2026-12-18 loop.
    const cand = allFlaggedCandidate(
      msg([
        { type: "text", text: BIG },
        { type: "text", text: "<conversation-checkpoint> secret summary </conversation-checkpoint>" },
      ]),
    );
    expect(cand).toBeNull();
  });

  test("rejects archive receipts hiding in a tool-output part", () => {
    const cand = allFlaggedCandidate(
      msg([
        { type: "text", text: BIG },
        { type: "tool", state: { output: "▣ archivecontext archived 12 messages → contexthistory:index:ses-1" } },
      ]),
    );
    expect(cand).toBeNull();
    // Same for the no-op receipt phrasings.
    expect(
      allFlaggedCandidate(msg([{ type: "text", text: "No messages processed. Skipped: none." }, { type: "text", text: BIG }])),
    ).toBeNull();
  });

  test("rejects messages below the floor, honors a custom floor", () => {
    expect(allFlaggedCandidate(msg([{ type: "text", text: "tiny" }]))).toBeNull();
    // Custom floor: same message passes with a lower minTokens.
    expect(allFlaggedCandidate(msg([{ type: "text", text: "tiny" }]), 1)).not.toBeNull();
  });

  test("counts tool-output payloads as tokens (context hogs)", () => {
    const cand = allFlaggedCandidate(
      msg([{ type: "tool", state: { output: "output-line ".repeat(1000), input: { command: "ls" } } }]),
    );
    expect(cand).not.toBeNull();
    expect(cand!.tokens).toBeGreaterThanOrEqual(500);
    expect(cand!.text).toContain("output-line");
  });
});
