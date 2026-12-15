import { describe, expect, test, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { preview, apply, undo, listBackups, clearBackups, computeChanges, unifiedDiff, isInsideRoot, toProjectRelative, type EditOp } from "./safety";

const cleanup: string[] = [];

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "refactor-safety-"));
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

function op(file: string, find: string, replace: string, count?: number): EditOp {
  return count === undefined ? { file, find, replace } : { file, find, replace, count };
}

describe("path guards", () => {
  test("isInsideRoot rejects traversal outside the project", () => {
    const root = project({ "a.ts": `x\n` });
    expect(isInsideRoot(root, "a.ts")).toBe(true);
    expect(isInsideRoot(root, "sub/a.ts")).toBe(true);
    expect(isInsideRoot(root, "../outside.ts")).toBe(false);
    expect(isInsideRoot(root, "/etc/passwd")).toBe(false);
    expect(isInsideRoot(root, "..")).toBe(false);
  });

  test("toProjectRelative normalizes to forward-slash relative paths", () => {
    const root = project({ "a.ts": `x\n` });
    expect(toProjectRelative(root, `${root}/a.ts`)).toBe("a.ts");
    expect(toProjectRelative(root, "./a.ts")).toBe("a.ts");
  });
});

describe("computeChanges", () => {
  test("replaces all occurrences and reports the count", () => {
    const root = project({ "a.ts": `foo();\nfoo();\nbar();\n` });
    const { changes, errors } = computeChanges(root, [op("a.ts", "foo", "baz")]);
    expect(errors).toEqual([]);
    expect(changes.length).toBe(1);
    expect(changes[0].occurrences).toBe(2);
    expect(changes[0].after).toBe(`baz();\nbaz();\nbar();\n`);
  });

  test("count mismatch aborts with a staleness error (all-or-nothing)", () => {
    const root = project({ "a.ts": `foo();\n` });
    const { changes, errors } = computeChanges(root, [op("a.ts", "foo", "baz", 3)]);
    expect(changes).toEqual([]);
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("expected 3 occurrences, found 1");
  });

  test("missing find-string aborts", () => {
    const root = project({ "a.ts": `nothing here\n` });
    const { changes, errors } = computeChanges(root, [op("a.ts", "ghost", "x")]);
    expect(changes).toEqual([]);
    expect(errors[0]).toContain("not found (0 occurrences)");
  });

  test("path traversal is refused", () => {
    const root = project({ "a.ts": `x\n` });
    const { errors } = computeChanges(root, [op("../evil.ts", "a", "b")]);
    expect(errors[0]).toContain("outside the project root");
  });

  test("duplicate ops for the same file are rejected", () => {
    const root = project({ "a.ts": `foo bar\n` });
    const { errors } = computeChanges(root, [op("a.ts", "foo", "x"), op("a.ts", "bar", "y")]);
    expect(errors[0]).toContain("duplicate op");
  });

  test("a stale op aborts the whole batch — no partial results", () => {
    const root = project({ "a.ts": `foo\n`, "b.ts": `keep\n` });
    const { changes, errors } = computeChanges(root, [op("a.ts", "foo", "baz"), op("b.ts", "ghost", "x")]);
    expect(errors.length).toBe(1);
    expect(changes).toEqual([]); // a.ts's valid op must NOT survive alongside b.ts's error
  });
});

describe("unifiedDiff", () => {
  test("emits each region exactly once: context, removals, additions", () => {
    const change = {
      file: "a.ts",
      occurrences: 1,
      before: `line1\nline2\nline3\n`,
      after: `line1\nCHANGED\nline3\n`,
    };
    const diff = unifiedDiff([change]);
    const lines = diff.split("\n");
    expect(lines.filter(l => l === " line1")).toEqual([" line1"]); // context appears once
    expect(lines).toContain("-line2");
    expect(lines).toContain("+CHANGED");
    expect(lines.filter(l => l === " line3")).toEqual([" line3"]);
    expect(diff).toContain("--- a/a.ts");
    expect(diff).toContain("+++ b/a.ts");
    expect(diff).toContain("@@");
  });

  test("pure append shows only additions", () => {
    const change = { file: "a.ts", occurrences: 1, before: `x\n`, after: `x\ny\n` };
    const diff = unifiedDiff([change]);
    expect(diff).toContain("+y");
    expect(diff).not.toContain("-x");
    expect(diff).toContain(" x"); // context kept
  });

  test("pure deletion shows only removals", () => {
    const change = { file: "a.ts", occurrences: 1, before: `x\ny\n`, after: `x\n` };
    const diff = unifiedDiff([change]);
    expect(diff).toContain("-y");
    expect(diff).not.toContain("+y");
    expect(diff).toContain(" x");
  });
});

describe("preview (dry-run)", () => {
  test("computes diff without touching files", () => {
    const root = project({ "a.ts": `const old = 1;\n` });
    const before = readFileSync(join(root, "a.ts"), "utf-8");
    const result = preview(root, [op("a.ts", "old", "new")]);
    expect(result.errors).toEqual([]);
    expect(result.changes.length).toBe(1);
    expect(result.diff).toContain("+const new = 1;");
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe(before); // untouched
    expect(existsSync(join(root, ".refactor-backup"))).toBe(false); // no backup on preview
  });
});

describe("apply", () => {
  test("dryRun defaults to true — no writes without explicit dryRun:false", async () => {
    const root = project({ "a.ts": `const old = 1;\n` });
    const r1 = await apply(root, [op("a.ts", "old", "new")]); // default
    expect(r1.applied).toBe(false);
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe(`const old = 1;\n`);

    const r2 = await apply(root, [op("a.ts", "old", "new")], { dryRun: true });
    expect(r2.applied).toBe(false);
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe(`const old = 1;\n`);
  });

  test("dryRun:false writes the file and creates a restorable backup", async () => {
    const root = project({ "src/a.ts": `const old = 1;\n` });
    const r = await apply(root, [op("src/a.ts", "old", "new")], { dryRun: false });
    expect(r.applied).toBe(true);
    expect(r.files).toEqual(["src/a.ts"]);
    expect(readFileSync(join(root, "src/a.ts"), "utf-8")).toBe(`const new = 1;\n`);
    expect(r.backupDir).toBeTruthy();
    expect(listBackups(root).length).toBe(1);

    // backup holds the ORIGINAL byte-exact
    const backupFile = join(r.backupDir!, "src/a.ts");
    expect(readFileSync(backupFile, "utf-8")).toBe(`const old = 1;\n`);
  });

  test("undo restores the original from the backup", async () => {
    const root = project({ "a.ts": `original\n` });
    await apply(root, [op("a.ts", "original", "changed")], { dryRun: false });
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe("changed\n");
    const u = undo(root);
    expect(u.errors).toEqual([]);
    expect(u.restored).toEqual(["a.ts"]);
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe("original\n");
  });

  test("undo with explicit backup name restores that backup", async () => {
    const root = project({ "a.ts": `v1\n` });
    const first = await apply(root, [op("a.ts", "v1", "v2")], { dryRun: false });
    await apply(root, [op("a.ts", "v2", "v3")], { dryRun: false });
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe("v3\n");
    const name = first.backupDir!.split("/").pop()!;
    const u = undo(root, name);
    expect(u.restored).toEqual(["a.ts"]);
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe("v1\n"); // backup = state BEFORE its apply
  });

  test("stale op → nothing written, no backup created", async () => {
    const root = project({ "a.ts": `live\n` });
    const r = await apply(root, [op("a.ts", "ghost", "x")], { dryRun: false });
    expect(r.applied).toBe(false);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe("live\n");
    expect(listBackups(root)).toEqual([]);
  });

  test("multi-file batch is all-or-nothing on error", async () => {
    const root = project({ "a.ts": `foo\n`, "b.ts": `keep\n` });
    const r = await apply(root, [op("a.ts", "foo", "bar"), op("b.ts", "ghost", "x")], { dryRun: false });
    expect(r.applied).toBe(false);
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe("foo\n"); // a.ts NOT changed
    expect(listBackups(root)).toEqual([]);
  });

  test("verify success → applied stays true", async () => {
    const root = project({ "a.ts": `foo\n` });
    const r = await apply(root, [op("a.ts", "foo", "bar")], { dryRun: false, verifyCommand: "true" });
    expect(r.applied).toBe(true);
    expect(r.verify?.ok).toBe(true);
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe("bar\n");
  });

  test("verify failure → automatic restore from backup", async () => {
    const root = project({ "a.ts": `original\n` });
    const r = await apply(root, [op("a.ts", "original", "broken")], { dryRun: false, verifyCommand: "false" });
    expect(r.applied).toBe(false);
    expect(r.verify?.ok).toBe(false);
    expect(r.errors[0]).toContain("automatically restored");
    expect(readFileSync(join(root, "a.ts"), "utf-8")).toBe("original\n"); // rolled back
  });

  test("no-op ops (find === replace) produce nothing-to-apply", async () => {
    const root = project({ "a.ts": `same\n` });
    const r = await apply(root, [op("a.ts", "same", "same")], { dryRun: false });
    expect(r.applied).toBe(false);
    expect(r.errors[0]).toContain("nothing to apply");
  });
});

describe("backups listing", () => {
  test("lists backups newest-last and clearBackups removes them", async () => {
    const root = project({ "a.ts": `v1\n` });
    expect(listBackups(root)).toEqual([]);
    await apply(root, [op("a.ts", "v1", "v2")], { dryRun: false });
    await apply(root, [op("a.ts", "v2", "v3")], { dryRun: false });
    const backups = listBackups(root);
    expect(backups.length).toBe(2);
    expect(backups[0] < backups[1]).toBe(true); // ISO stamps sort chronologically
    clearBackups(root);
    expect(listBackups(root)).toEqual([]);
  });
});
