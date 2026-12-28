import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createSkillTool } from "./skill";
import { createSqliteMemoryStore } from "../storage/sqlite";
import type { MemoryStore } from "../storage/sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

describe("skill tool", () => {
  let tmpDir: string;
  let store: MemoryStore;
  let tool: ReturnType<typeof createSkillTool>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-test-"));
    const dbPath = path.join(tmpDir, "memory.db");
    store = createSqliteMemoryStore(tmpDir, dbPath);
    tool = createSkillTool(store);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("list returns message when no skills exist", async () => {
    const result = await tool.execute({ mode: "list" });
    expect(result).toContain("No skill nodes found");
  });

  test("create then list shows the skill", async () => {
    const createResult = await tool.execute({
      mode: "create",
      label: "skill:test-pattern",
      content: "# Test Pattern\n\nThis is a test skill.",
      summary: "A test skill for unit testing",
      keywords: "test,pattern,skill",
    });
    expect(createResult).toContain("Created skill node: skill:test-pattern");

    const listResult = await tool.execute({ mode: "list" });
    expect(listResult).toContain("skill:test-pattern");
    expect(listResult).toContain("A test skill for unit testing");
  });

  test("create with existing label fails", async () => {
    await tool.execute({
      mode: "create",
      label: "skill:dup",
      content: "content",
    });
    const result = await tool.execute({
      mode: "create",
      label: "skill:dup",
      content: "content2",
    });
    expect(result).toContain("already exists");
  });

  test("load returns full content", async () => {
    await tool.execute({
      mode: "create",
      label: "skill:loadable",
      content: "# Loadable\n\nFull content here.",
      summary: "A loadable skill",
    });

    const result = await tool.execute({ mode: "load", label: "skill:loadable" });
    expect(result).toContain("# Skill: skill:loadable");
    expect(result).toContain("Full content here.");
    expect(result).toContain("A loadable skill");
  });

  test("load with missing label returns error", async () => {
    const result = await tool.execute({ mode: "load", label: "skill:nonexistent" });
    expect(result).toContain("Error: skill node not found");
  });

  test("load without label returns error", async () => {
    const result = await tool.execute({ mode: "load" });
    expect(result).toContain("label is required");
  });

  test("update modifies existing skill", async () => {
    await tool.execute({
      mode: "create",
      label: "skill:updatable",
      content: "original content",
      summary: "original summary",
    });

    const result = await tool.execute({
      mode: "update",
      label: "skill:updatable",
      content: "updated content",
    });
    expect(result).toContain("Updated skill node: skill:updatable");

    const loadResult = await tool.execute({ mode: "load", label: "skill:updatable" });
    expect(loadResult).toContain("updated content");
    expect(loadResult).not.toContain("original content");
  });

  test("update with missing skill returns error", async () => {
    const result = await tool.execute({
      mode: "update",
      label: "skill:ghost",
      content: "new content",
    });
    expect(result).toContain("Error: skill node not found");
  });

  test("update without any fields returns error", async () => {
    await tool.execute({
      mode: "create",
      label: "skill:no-fields",
      content: "content",
    });
    const result = await tool.execute({ mode: "update", label: "skill:no-fields" });
    expect(result).toContain("provide at least one");
  });

  test("list with query filters results", async () => {
    await tool.execute({
      mode: "create",
      label: "skill:alpha",
      content: "alpha content",
      summary: "alpha skill",
    });
    await tool.execute({
      mode: "create",
      label: "skill:beta",
      content: "beta content",
      summary: "beta skill",
    });

    const result = await tool.execute({ mode: "list", query: "alpha" });
    expect(result).toContain("skill:alpha");
    expect(result).not.toContain("skill:beta");
  });

  test("unknown mode returns error", async () => {
    const result = await tool.execute({ mode: "bogus" });
    expect(result).toContain("Unknown mode: bogus");
  });
});
