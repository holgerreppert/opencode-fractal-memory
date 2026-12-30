/**
 * Conformance tests for the node-creation source invariant
 * (plan:enforce-node-creation-invariants).
 *
 * L1 — CreateNodeInput.source is required at the type level (tsc gate).
 * L2 — queryCreateNode throws when source is missing/empty: these tests pin
 *      the runtime backstop for callers that bypass the compiler (casts, JS
 *      callers), and assert a fresh store never holds a NULL-source row.
 *
 * Every createNode here passes `embedding: null` to stay off the ONNX model.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { CreateNodeInput } from "../domain/ports/MemoryStore";
import { createMemoryStore } from "../memory";

async function mkTmpDir(): Promise<{ dir: string; globalDbPath: string }> {
  const root = await fs.mkdtemp(path.join("/tmp/", "opencode-source-invariant-"));
  return { dir: root, globalDbPath: path.join(root, "global-memory.db") };
}

describe("source invariant (plan:enforce-node-creation-invariants)", () => {
  test("throws when source is missing — compiler-bypass backstop", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    // Simulate a caller that bypassed the type system (cast / JS caller).
    const noSource = {
      scope: "global",
      label: "test:no-source",
      content: "body",
      embedding: null,
    } as unknown as CreateNodeInput;

    await expect(store.createNode(noSource)).rejects.toThrow(/"source" is required/);
  });

  test("throws when source is empty or whitespace", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    for (const bad of ["", "   "]) {
      await expect(
        store.createNode({
          scope: "global",
          label: "test:empty-source",
          content: "body",
          embedding: null,
          source: bad,
        }),
      ).rejects.toThrow(/"source" is required/);
    }
  });

  test("explicit source persists through a re-read", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    const created = await store.createNode({
      scope: "global",
      label: "test:provenance",
      content: "body",
      embedding: null,
      source: "test",
    });
    expect(created.source).toBe("test");

    const rows = await store.listNodes("all");
    const row = rows.find((n) => n.id === created.id);
    expect(row?.source).toBe("test");
  });

  test("fresh store: seeds + writes leave zero NULL-source rows", async () => {
    const { dir, globalDbPath } = await mkTmpDir();
    const store = createMemoryStore(dir, globalDbPath);
    await store.ensureSeed();

    await store.createNode({
      scope: "project",
      label: "test:write-a",
      content: "a",
      embedding: null,
      source: "manual",
    });
    await store.createNode({
      scope: "global",
      label: "test:write-b",
      content: "b",
      embedding: null,
      source: "reflection",
    });

    const nodes = await store.listNodes("all");
    expect(nodes.length).toBeGreaterThanOrEqual(3);

    const offenders = nodes.filter(
      (n) => typeof n.source !== "string" || n.source.trim() === "",
    );
    // empty array = every row (seeds included) carries provenance
    expect(offenders.map((n) => n.label)).toEqual([]);
  });
});
