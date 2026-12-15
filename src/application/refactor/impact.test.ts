import { describe, expect, test, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  analyzeSymbolImpact,
  analyzeFileImpact,
  scanOccurrences,
  scanImporters,
  specifierMatchesTarget,
} from "./impact";
import { CodeGraph } from "../graph/graph";

function makeProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "refactor-impact-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf-8");
  }
  return root;
}

const cleanup: string[] = [];
function project(files: Record<string, string>): string {
  const root = makeProject(files);
  cleanup.push(root);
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

// CodeGraph requires >=10 nodes for hasGraph in the tool, but these unit
// tests call the analyzers directly — a small hand-built graph is fine.
function graphWith(defs: Array<{ file: string; name: string; line: number; kind?: string }>): CodeGraph {
  const g = new CodeGraph();
  for (const d of defs) {
    const fileId = g.addFile(d.file);
    const symId = g.addSymbol(d.file, d.name, d.kind ?? "function", d.line);
    g.addEdge(symId, fileId, "defined_in");
  }
  return g;
}

describe("specifierMatchesTarget", () => {
  test("matches relative specifiers regardless of extension and index suffix", () => {
    expect(specifierMatchesTarget("./detect", "src/graph/detect.ts")).toBe(true);
    expect(specifierMatchesTarget("../graph/detect", "src/graph/detect.ts")).toBe(true);
    expect(specifierMatchesTarget("src/graph/detect.ts", "src/graph/detect.ts")).toBe(true);
    expect(specifierMatchesTarget("./foo/index", "src/foo/index.ts")).toBe(true);
  });

  test("rejects bare modules, partial names and different files", () => {
    expect(specifierMatchesTarget("react", "src/react.ts")).toBe(false); // bare module
    expect(specifierMatchesTarget("./detectLanguage", "src/graph/detect.ts")).toBe(false);
    expect(specifierMatchesTarget("./other", "src/graph/detect.ts")).toBe(false);
    expect(specifierMatchesTarget("/src/graph/detect", "src/graph/detect.ts")).toBe(true); // root-absolute
    expect(specifierMatchesTarget("/abs/path/detect", "src/graph/detect.ts")).toBe(false); // different tree
  });
});

describe("scanOccurrences", () => {
  test("counts word-boundary hits per file with capped line lists", () => {
    const root = project({
      "a.ts": `const renameUser = 1;\nrenameUser();\n// renameUser in a comment\nrenameUserX();\n`,
      "b.ts": `import { renameUser } from "./a";\nrenameUser(2);\n`,
      "skip.txt": `renameUser\n`,
    });
    const occ = scanOccurrences(root, "renameUser");
    expect(occ.length).toBe(2); // .txt not a code extension
    const a = occ.find(o => o.file.endsWith("a.ts"))!;
    const b = occ.find(o => o.file.endsWith("b.ts"))!;
    expect(a.count).toBe(3); // renameUserX must NOT count
    expect(a.lines).toEqual([1, 2, 3]);
    expect(b.count).toBe(2);
  });

  test("returns empty for a symbol that does not exist", () => {
    const root = project({ "a.ts": `const real = 1;\n` });
    expect(scanOccurrences(root, "missing")).toEqual([]);
  });
});

describe("analyzeSymbolImpact", () => {
  test("aggregates graph defs + textual occurrences and flags cross-file risk", () => {
    const root = project({
      "src/user.ts": `export function renameUser() {\n  renameUser();\n}\n`,
      "src/caller.ts": `import { renameUser } from "./user";\nrenameUser();\n`,
    });
    const graph = graphWith([
      { file: "src/user.ts", name: "renameUser", line: 1 },
    ]);
    const impact = analyzeSymbolImpact(root, graph, "renameUser");
    expect(impact.definitions).toEqual([{ file: "src/user.ts", line: 1, kind: "function" }]);
    expect(impact.totalOccurrences).toBe(4); // 2 in user.ts + 2 in caller.ts (import + call)
    expect(impact.filesTouched).toBe(2);
    expect(impact.exported).toBe(true);
    expect(impact.risk).toBe("high"); // exported + cross-file
    expect(impact.notes.some(n => n.includes("cross-file"))).toBe(true);
  });

  test("zero occurrences → low risk + dead-code note", () => {
    const root = project({ "a.ts": `const nothing = 1;\n` });
    const impact = analyzeSymbolImpact(root, null, "ghost");
    expect(impact.risk).toBe("low");
    expect(impact.totalOccurrences).toBe(0);
    expect(impact.notes.some(n => n.includes("dead-code"))).toBe(true);
    expect(impact.notes.some(n => n.includes("graph unavailable"))).toBe(true);
  });

  test("exact name filter: 'user' does not pick up 'userService' definitions", () => {
    const root = project({ "a.ts": `const user = 1;\n` });
    const graph = graphWith([
      { file: "src/a.ts", name: "user", line: 1 },
      { file: "src/b.ts", name: "userService", line: 9 },
    ]);
    const impact = analyzeSymbolImpact(root, graph, "user");
    expect(impact.definitions.length).toBe(1);
    expect(impact.definitions[0].file).toBe("src/a.ts");
  });

  test("same name defined in two files → ambiguous, high risk", () => {
    const root = project({
      "a.ts": `function helper() {}\nhelper();\n`,
      "b.ts": `function helper() {}\nhelper();\n`,
    });
    const graph = graphWith([
      { file: "a.ts", name: "helper", line: 1 },
      { file: "b.ts", name: "helper", line: 1 },
    ]);
    const impact = analyzeSymbolImpact(root, graph, "helper");
    expect(impact.risk).toBe("high");
    expect(impact.notes.some(n => n.includes("multiple files"))).toBe(true);
  });
});

describe("scanImporters + analyzeFileImpact", () => {
  test("finds textual importers with line numbers, skips self", () => {
    const root = project({
      "src/util.ts": `export const x = 1;\n`,
      "src/app.ts": `import { x } from "./util";\nimport y from "../src/util";\n`,
      "src/other.ts": `import { z } from "./util-extra";\n`,
    });
    const importers = scanImporters(root, "src/util.ts");
    expect(importers.length).toBe(2);
    expect(importers.every(i => i.file.endsWith("app.ts"))).toBe(true);
    expect(importers.map(i => i.line)).toEqual([1, 2]);
  });

  test("file impact: dependents from graph + textual importers, warns when scan beats graph", () => {
    const root = project({
      "src/util.ts": `export const x = 1;\n`,
      "src/a.ts": `import { x } from "./util";\n`,
      "src/b.ts": `import { x } from "./util";\n`,
    });
    const graph = graphWith([{ file: "src/util.ts", name: "x", line: 1, kind: "const" }]);
    const impact = analyzeFileImpact(root, graph, "src/util.ts");
    expect(impact.exists).toBe(true);
    expect(impact.textualImporters.length).toBe(2);
    expect(impact.risk).toBe("medium"); // cross-file, 2 importers
    // graph has no import edges (hand-built) → scan found more than graph
    expect(impact.notes.some(n => n.includes("stale or partial"))).toBe(true);
  });

  test("missing file → exists:false + note", () => {
    const root = project({ "a.ts": `const a = 1;\n` });
    const impact = analyzeFileImpact(root, null, "src/nope.ts");
    expect(impact.exists).toBe(false);
    expect(impact.notes.some(n => n.includes("not found on disk"))).toBe(true);
  });
});
