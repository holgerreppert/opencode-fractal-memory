import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodeGraph } from "./graph";
import { extractFile, flattenStructure, maskOutsideRegions, svelteScriptRegions, type FlatDef } from "./extract";
import { getFileContext } from "./query";

function span(startLine: number): {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
} {
  return { startLine, startColumn: 0, endLine: startLine + 1, endColumn: 1 };
}

function item(partial: {
  kind: string;
  name?: string | undefined;
  startLine?: number;
  children?: unknown[];
}): unknown {
  return {
    kind: partial.kind,
    name: partial.name,
    span: span(partial.startLine ?? 0),
    children: (partial.children ?? []) as never[],
  };
}

describe("flattenStructure", () => {
  test("collects top-level declarations", () => {
    const structure = [
      item({ kind: "function_declaration", name: "hasGraph", startLine: 9 }),
      item({ kind: "function_declaration", name: "createGraphSearchHintHandler", startLine: 21 }),
    ];
    const out: FlatDef[] = [];
    flattenStructure(structure as never[], 0, out);
    expect(out).toEqual([
      { name: "hasGraph", kind: "function_declaration", line: 10, startLine: 9, endLine: 10 },
      { name: "createGraphSearchHintHandler", kind: "function_declaration", line: 22, startLine: 21, endLine: 22 },
    ]);
  });

  test("ignores nested arrow-function parameters (depth > 0)", () => {
    // tree-sitter reports arrow callbacks with their parameter name
    // (`.filter(n => ...)` → name "n"). These must NOT pollute the graph.
    const structure = [
      item({
        kind: "function_declaration",
        name: "hasGraph",
        startLine: 9,
        children: [
          item({ kind: "arrow_function", name: "n", startLine: 51 }),
          item({ kind: "arrow_function", name: "m", startLine: 54 }),
        ],
      }),
    ];
    const out: FlatDef[] = [];
    flattenStructure(structure as never[], 0, out);
    expect(out).toEqual([
      { name: "hasGraph", kind: "function_declaration", line: 10, startLine: 9, endLine: 10 },
    ]);
    expect(out.some(d => d.name === "n" || d.name === "m")).toBe(false);
  });

  test("includes class methods but not their nested arrows", () => {
    // Class methods have real names and anchor member-call edges
    // (`this.doThing()`); arrow callbacks inside them keep the param-name
    // pollution the depth filter exists to prevent.
    const structure = [
      item({
        kind: "Class",
        name: "Foo",
        startLine: 1,
        children: [
          item({
            kind: "Method",
            name: "bar",
            startLine: 3,
            children: [
              item({ kind: "arrow_function", name: "p", startLine: 4 }),
            ],
          }),
          item({ kind: "Method", name: "baz", startLine: 6 }),
        ],
      }),
    ];
    const out: FlatDef[] = [];
    flattenStructure(structure as never[], 0, out);
    expect(out).toEqual([
      { name: "Foo", kind: "Class", line: 2, startLine: 1, endLine: 2 },
      { name: "bar", kind: "Method", line: 4, startLine: 3, endLine: 4 },
      { name: "baz", kind: "Method", line: 7, startLine: 6, endLine: 7 },
    ]);
    expect(out.some(d => d.name === "p")).toBe(false);
  });

  test("excludes interface members (bipartite-edges guard)", () => {
    // Interface members have no bodies to anchor — including them resurrects
    // the old interface-sourced calls/references bug.
    const structure = [
      item({
        kind: "Interface",
        name: "Store",
        startLine: 1,
        children: [
          item({ kind: "Method", name: "get", startLine: 3 }),
        ],
      }),
    ];
    const out: FlatDef[] = [];
    flattenStructure(structure as never[], 0, out);
    expect(out).toEqual([
      { name: "Store", kind: "Interface", line: 2, startLine: 1, endLine: 2 },
    ]);
    expect(out.some(d => d.name === "get")).toBe(false);
  });
});

describe("extractFile placeholder symbols", () => {
  const wasmMod = {
    availableLanguages: () => ["typescript"],
    process: (_source: string, _config: Record<string, unknown>) => ({
      language: "typescript",
      structure: [
        {
          kind: "function_declaration",
          name: "main",
          span: span(0),
          children: [],
          signature: "function main(",
          bodySpan: undefined,
        },
        {
          kind: "function_declaration",
          name: "helper",
          span: span(5),
          children: [],
          signature: "function helper(",
          bodySpan: undefined,
        },
      ],
      symbols: [
        { name: "main", kind: "function", span: span(0) },
        { name: "helper", kind: "function", span: span(5) },
      ],
      imports: [],
      free: () => {},
    }),
  };

  test("does not create kind=unknown line=0 placeholder symbols for callees", () => {
    const g = new CodeGraph();
    const source = `function main() { helper(); }\nfunction helper() {}\n`;
    extractFile("src/a.ts", source, wasmMod as never, g);

    const unknownPlaceholders: { id: string; label: string }[] = [];
    g.graph.forEachNode((id, attrs) => {
      const n = attrs as { type: string; kind?: string; line?: number; label: string };
      if (n.type === "symbol" && (n.kind === "unknown" || n.line === 0)) {
        unknownPlaceholders.push({ id, label: n.label });
      }
    });
    expect(unknownPlaceholders).toEqual([]);
  });

  test("getFileContext returns only real symbols with real kinds and lines", () => {
    const g = new CodeGraph();
    const source = `function main() { helper(); }\nfunction helper() {}\n`;
    extractFile("src/a.ts", source, wasmMod as never, g);

    const ctx = getFileContext(g, "src/a.ts");
    expect(ctx).not.toBeNull();
    const names = ctx!.symbols.map(s => s.name).sort();
    expect(names).toEqual(["helper", "main"]);
    for (const sym of ctx!.symbols) {
      expect(sym.kind).not.toBe("unknown");
      expect(sym.line).toBeGreaterThan(0);
    }
  });

  test("call edges target the existing symbol node, not a duplicate", () => {
    const g = new CodeGraph();
    const source = `function main() { helper(); }\nfunction helper() {}\n`;
    extractFile("src/a.ts", source, wasmMod as never, g);

    // Exactly one symbol node named "helper" (no unknown/line-0 duplicate).
    const helpers: string[] = [];
    g.graph.forEachNode((id, attrs) => {
      const n = attrs as { type: string; label: string };
      if (n.type === "symbol" && n.label === "helper") helpers.push(id);
    });
    expect(helpers).toHaveLength(1);
  });
});

describe("extractFile import edges (file→file, resolved paths)", () => {
  const wasmWithImports = (imports: { source: string }[]) => ({
    availableLanguages: () => ["typescript"],
    process: (source: string, _config: Record<string, unknown>) => ({
      language: "typescript",
      structure: [
        {
          kind: "function_declaration",
          name: "main",
          span: span(0),
          children: [],
          signature: "function main(",
          bodySpan: undefined,
        },
      ],
      symbols: [{ name: "main", kind: "function", span: span(0) }],
      imports: source.includes("import")
        ? imports.map(i => ({ ...i, items: [], isWildcard: false, alias: undefined }))
        : [],
      free: () => {},
    }),
  });

  test("import edge is file→file with resolved absolute path, not symbol→file with relative id", () => {
    const dir = mkdtempSync(join(tmpdir(), "graph-import-"));
    try {
      const utilPath = join(dir, "util.ts");
      const appPath = join(dir, "app.ts");
      writeFileSync(utilPath, "export const x = 1;\n");
      writeFileSync(appPath, 'import { x } from "./util";\nexport const y = x;\n');

      const g = new CodeGraph();
      const wasmMod = wasmWithImports([{ source: 'import { x } from "./util"' }]);
      extractFile(utilPath, "export const x = 1;\n", wasmMod as never, g);
      extractFile(appPath, 'import { x } from "./util";\nexport const y = x;\n', wasmMod as never, g);

      // No phantom relative file nodes
      const nodeIds: string[] = [];
      g.graph.forEachNode(id => nodeIds.push(id));
      expect(nodeIds.some(id => id.startsWith("file::./"))).toBe(false);

      // Out-edge from app.ts file node → util.ts file node with relation "imports"
      const ctx = getFileContext(g, appPath);
      expect(ctx).not.toBeNull();
      expect(ctx!.imports).toContain(utilPath);

      // In-edge on util.ts file node → app.ts file node (dependents)
      const ctxUtil = getFileContext(g, utilPath);
      expect(ctxUtil).not.toBeNull();
      expect(ctxUtil!.dependents).toContain(appPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unresolvable import (file not on disk) creates no edge and no phantom node", () => {
    const dir = mkdtempSync(join(tmpdir(), "graph-import-"));
    try {
      const appPath = join(dir, "app.ts");
      writeFileSync(appPath, 'import { x } from "./missing";\n');

      const g = new CodeGraph();
      const wasmMod = wasmWithImports([{ source: 'import { x } from "./missing"' }]);
      extractFile(appPath, 'import { x } from "./missing";\n', wasmMod as never, g);

      const nodeIds: string[] = [];
      g.graph.forEachNode(id => nodeIds.push(id));
      // No file::./missing or file::<dir>/missing phantom
      expect(nodeIds.some(id => id.includes("missing"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("svelteScriptRegions + maskOutsideRegions", () => {
  test("extracts instance script content with correct offsets", () => {
    const src = '<script lang="ts">let a = 1;</script>\n<div />\n';
    const regions = svelteScriptRegions(src);
    expect(regions.length).toBe(1);
    expect(src.slice(regions[0].start, regions[0].end)).toBe("let a = 1;");
  });

  test("extracts both instance and module blocks", () => {
    const src = '<script context="module">export const M = 1;</script>\n<script lang="ts">let b = 2;</script>\n';
    const regions = svelteScriptRegions(src);
    expect(regions.length).toBe(2);
    expect(src.slice(regions[0].start, regions[0].end)).toBe("export const M = 1;");
    expect(src.slice(regions[1].start, regions[1].end)).toBe("let b = 2;");
  });

  test("no script block → empty regions", () => {
    expect(svelteScriptRegions("<div><p>hi</p></div>\n")).toEqual([]);
  });

  test("regex fallback: parse throws on mismatched tags, script still found", () => {
    const src = '<div><span></div></span>\n<script>let c = 3;</script>\n';
    const regions = svelteScriptRegions(src);
    expect(regions.length).toBe(1);
    expect(src.slice(regions[0].start, regions[0].end)).toBe("let c = 3;");
  });

  test("masking blanks non-script chars but preserves newlines (absolute line numbers)", () => {
    const src = '<div>\n  <p>x</p>\n</div>\n<script>\nlet d = 4;\n</script>\n<span>y</span>\n';
    const regions = svelteScriptRegions(src);
    const masked = maskOutsideRegions(src, regions);
    // same length — nothing added or removed
    expect(masked.length).toBe(src.length);
    // identical newline structure → identical line count
    expect(masked.split("\n").length).toBe(src.split("\n").length);
    // script body verbatim
    expect(masked).toContain("let d = 4;");
    // markup blanked (no tag text survives outside the script)
    expect(masked).not.toContain("<p>");
    expect(masked).not.toContain("<span>");
    // line 5 (index 4) still holds the script line, unshifted
    expect(masked.split("\n")[4]).toBe("let d = 4;");
  });

  test("maskOutsideRegions with zero regions returns empty string", () => {
    expect(maskOutsideRegions("anything", [])).toBe("");
  });
});
