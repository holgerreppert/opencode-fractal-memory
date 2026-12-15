import { describe, expect, test, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { executeRefactorTool } from "./refactor";

const cleanup: string[] = [];

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "refactor-tool-"));
  cleanup.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf-8");
  }
  return root;
}

afterAll(() => {
  for (const dir of cleanup) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

describe("executeRefactorTool — mode dispatch", () => {
  test("unknown/missing mode returns a real error (no undefined fallthrough)", async () => {
    const r = await executeRefactorTool({ mode: "nope" as never });
    expect(String(r.error)).toContain("mode is required");
  });

  test("impact without symbol or file errors before touching the graph", async () => {
    const r = await executeRefactorTool({ mode: "impact" });
    expect(String(r.error)).toContain("symbol");
  });

  test("apply without ops errors", async () => {
    const r = await executeRefactorTool({ mode: "apply" });
    expect(String(r.error)).toContain("ops");
  });

  test("apply rejects oversized batches", async () => {
    const ops = Array.from({ length: 51 }, (_, i) => ({ file: `f${i}.ts`, find: "a", replace: "b" }));
    const r = await executeRefactorTool({ mode: "apply", ops });
    expect(String(r.error)).toContain("too many ops");
  });
});

describe("executeRefactorTool — apply flow", () => {
  test("dry-run default: returns diff, writes nothing, hints dryRun:false", async () => {
    const root = project({ "a.ts": `const old = 1;\n` });
    const r = await executeRefactorTool(
      { mode: "apply", ops: [{ file: "a.ts", find: "old", replace: "new" }] },
      root,
    );
    expect(r.dryRun).toBe(true);
    expect(r.applied).toBe(false);
    expect(String(r.diff)).toContain("+const new = 1;");
    expect(String(r.hint)).toContain("DRY RUN");
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe(`const old = 1;\n`);
  });

  test("dryRun:false applies, reports backup name, undo restores", async () => {
    const root = project({ "a.ts": `original\n` });
    const r = await executeRefactorTool(
      { mode: "apply", ops: [{ file: "a.ts", find: "original", replace: "changed" }], dryRun: false },
      root,
    );
    expect(r.applied).toBe(true);
    expect(r.files).toEqual(["a.ts"]);
    expect(typeof r.backup).toBe("string");
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe("changed\n");

    const u = await executeRefactorTool({ mode: "undo" }, root);
    expect(u.restored).toEqual(["a.ts"]);
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe("original\n");
  });

  test("dryRun:false with failing verifyCommand auto-restores", async () => {
    const root = project({ "a.ts": `safe\n` });
    const r = await executeRefactorTool(
      { mode: "apply", ops: [{ file: "a.ts", find: "safe", replace: "broken" }], dryRun: false, verifyCommand: "false" },
      root,
    );
    expect(r.applied).toBe(false);
    expect(String((r.verify as { ok?: boolean }).ok)).toBe("false");
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe("safe\n");
  });

  test("stale op → applied:false with error, file untouched", async () => {
    const root = project({ "a.ts": `live\n` });
    const r = await executeRefactorTool(
      { mode: "apply", ops: [{ file: "a.ts", find: "ghost", replace: "x" }], dryRun: false },
      root,
    );
    expect(r.applied).toBe(false);
    expect(String(r.errors)).toContain("not found");
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe("live\n");
  });
});

describe("executeRefactorTool — backups mode", () => {
  test("lists backups and clears with backup:'clear'", async () => {
    const root = project({ "a.ts": `v1\n` });
    const empty = await executeRefactorTool({ mode: "backups" }, root);
    expect(empty.backups).toEqual([]);

    await executeRefactorTool(
      { mode: "apply", ops: [{ file: "a.ts", find: "v1", replace: "v2" }], dryRun: false },
      root,
    );
    const listed = await executeRefactorTool({ mode: "backups" }, root);
    expect((listed.backups as string[]).length).toBe(1);

    const cleared = await executeRefactorTool({ mode: "backups", backup: "clear" }, root);
    expect(cleared.cleared).toBe(true);
    const after = await executeRefactorTool({ mode: "backups" }, root);
    expect(after.backups).toEqual([]);
  });

  test("undo with no backups returns a helpful error, not a crash", async () => {
    const root = project({ "a.ts": `x\n` });
    const r = await executeRefactorTool({ mode: "undo" }, root);
    expect(String(r.errors)).toContain("no backups");
  });
});
