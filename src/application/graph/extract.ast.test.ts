import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { CodeGraph } from "./graph";
import { extractFile, wrapWasmModule, type RawWasmModule, type WasmModule } from "./extract";
import { callees, callers } from "./query";

// Real @xberg-io/tree-sitter-language-pack-wasm — these tests exercise the
// actual AST walk (walkRefs): span attribution, callee-field resolution and
// the bipartite-regression guard. Mocks cannot cover any of that.
const req = createRequire(import.meta.url);
const wasmMod: WasmModule = wrapWasmModule(req("@xberg-io/tree-sitter-language-pack-wasm") as RawWasmModule);

const FILE = "/virtual/proj/ast.ts";

function extract(source: string): CodeGraph {
  const g = new CodeGraph();
  extractFile(FILE, source, wasmMod, g);
  return g;
}

function calleeNames(g: CodeGraph, symbol: string): string[] {
  return callees(g, symbol).map(r => r.callee.name).sort();
}

function callerNames(g: CodeGraph, symbol: string): string[] {
  return callers(g, symbol).map(r => r.caller.name).sort();
}

function relationPairs(g: CodeGraph, relation: string): Array<[string, string]> {
  const label = (id: string): string => {
    let found = id;
    (g.graph as { forEachNode(cb: (id: string, attrs: Record<string, unknown>) => void): void }).forEachNode((nid, attrs) => {
      if (nid === id) found = String(attrs.label ?? id);
    });
    return found;
  };
  const pairs: Array<[string, string]> = [];
  (g.graph as {
    forEachEdge(cb: (key: string, attrs: Record<string, unknown>, source: string, target: string) => void): void;
  }).forEachEdge((_key, attrs, source, target) => {
    if (attrs.relation === relation) pairs.push([label(source), label(target)]);
  });
  return pairs;
}

describe("extractFile AST call attribution (real tree-sitter)", () => {
  test("call edge only from the def containing the call — no complete bipartite graph", () => {
    const src = [
      "function alpha() {", // 0
      "  helper();", // 1
      "}", // 2
      "function beta() {}", // 3
      "function helper() {}", // 4
      "", // 5
    ].join("\n");
    const g = extract(src);

    expect(calleeNames(g, "alpha")).toEqual(["helper"]);
    // Regression: the old regex pass drew every def → every callee.
    expect(calleeNames(g, "beta")).toEqual([]);
    expect(callerNames(g, "helper")).toEqual(["alpha"]);
  });

  test("member call resolves to the last identifier segment", () => {
    const src = [
      "function main() {", // 0
      "  service.helper();", // 1
      "}", // 2
      "function helper() {}", // 3
      "", // 4
    ].join("\n");
    const g = extract(src);
    expect(calleeNames(g, "main")).toEqual(["helper"]);
    expect(callerNames(g, "helper")).toEqual(["main"]);
  });

  test("call inside a class method attributes to the method — class methods are symbols", () => {
    const src = [
      "class Runner {", // 0
      "  step() {", // 1
      "    helper();", // 2
      "  }", // 3
      "}", // 4
      "function helper() {}", // 5
      "", // 6
    ].join("\n");
    const g = extract(src);
    expect(calleeNames(g, "step")).toEqual(["helper"]);
    expect(callerNames(g, "helper")).toEqual(["step"]);
    // the class no longer absorbs its methods' call sites (innermost span wins)
    expect(calleeNames(g, "Runner")).toEqual([]);
  });

  test("member call between class methods creates the edge", () => {
    const src = [
      "class Runner {", // 0
      "  run() {", // 1
      "    return this.doThing();", // 2
      "  }", // 3
      "  doThing() { return 1; }", // 4
      "}", // 5
      "", // 6
    ].join("\n");
    const g = extract(src);
    expect(calleeNames(g, "run")).toEqual(["doThing"]);
    expect(callerNames(g, "doThing")).toEqual(["run"]);
  });

  test("interface methods are not symbols (bipartite-edges guard)", () => {
    const src = [
      "interface Store {", // 0
      "  get(): string;", // 1
      "}", // 2
      "", // 3
    ].join("\n");
    const g = extract(src);
    let hasGet = false;
    (g.graph as { forEachNode(cb: (id: string, attrs: Record<string, unknown>) => void): void }).forEachNode((_id, attrs) => {
      if (attrs.type === "symbol" && attrs.label === "get") hasGet = true;
    });
    expect(hasGet).toBe(false);
  });

  test("module top-level call outside every def creates no edge", () => {
    const src = [
      "function helper() {}", // 0
      "helper();", // 1 — module initializer, not a symbol
      "function other() {}", // 2
      "", // 3
    ].join("\n");
    const g = extract(src);
    expect(callerNames(g, "helper")).toEqual([]);
    expect(calleeNames(g, "other")).toEqual([]);
  });

  test("self-call is skipped", () => {
    const src = [
      "function rec(n: number) {", // 0
      "  if (n > 0) rec(n - 1);", // 1
      "}", // 2
      "", // 3
    ].join("\n");
    const g = extract(src);
    expect(callerNames(g, "rec")).toEqual([]);
    expect(calleeNames(g, "rec")).toEqual([]);
  });

  test("new-expression is a call edge (regex parity: `new Thing()`)", () => {
    const src = [
      "class Thing {}", // 0
      "function make() {", // 1
      "  return new Thing();", // 2
      "}", // 3
      "", // 4
    ].join("\n");
    const g = extract(src);
    expect(calleeNames(g, "make")).toContain("Thing");
  });

  test("type_identifier sites become references edges, attributed by span", () => {
    const src = [
      "interface Config { retries: number }", // 0
      "function load(c: Config) {}", // 1
      "", // 2
    ].join("\n");
    const g = extract(src);
    const refs = relationPairs(g, "references");
    expect(refs).toContainEqual(["load", "Config"]);
    // The interface's own name (a type_identifier at its def row) must not
    // self-reference.
    expect(refs).not.toContainEqual(["Config", "Config"]);
  });

  test("localName filter: calls to undefined callees create no nodes or edges", () => {
    const src = [
      "function main() {", // 0
      "  externalLib.run();", // 1
      "  printf('x');", // 2
      "}", // 3
      "", // 4
    ].join("\n");
    const g = extract(src);
    expect(calleeNames(g, "main")).toEqual([]);
    // No placeholder symbol nodes for externalLib/printf
    let placeholder = false;
    (g.graph as { forEachNode(cb: (id: string, attrs: Record<string, unknown>) => void): void }).forEachNode((_id, attrs) => {
      if (attrs.type === "symbol" && (attrs.kind === "unknown" || attrs.line === 0)) placeholder = true;
    });
    expect(placeholder).toBe(false);
  });
});

describe("extractFile .svelte script-block extraction (real tree-sitter + svelte/compiler)", () => {
  const SVELTE_FILE = "/virtual/proj/App.svelte";

  function extractSvelte(src: string, file = SVELTE_FILE): CodeGraph {
    const g = new CodeGraph();
    extractFile(file, src, wasmMod, g);
    return g;
  }

  test("symbols come from <script lang=\"ts\"> — markup contributes none", () => {
    const src = [
      "<script lang=\"ts\">", // 0
      "  export function greet(name: string): string {", // 1
      "    return 'hi ' + name;", // 2
      "  }", // 3
      "</script>", // 4
      "<div>", // 5
      "  <p>{greet('you')}</p>", // 6
      "</div>", // 7
      "", // 8
    ].join("\n");
    const g = extractSvelte(src);
    const symbols: string[] = [];
    (g.graph as { forEachNode(cb: (id: string, attrs: Record<string, unknown>) => void): void }).forEachNode((_id, attrs) => {
      if (attrs.type === "symbol") symbols.push(String(attrs.label));
    });
    expect(symbols).toContain("greet");
  });

  test("line numbers stay absolute — script after markup keeps original file lines", () => {
    const src = [
      "<!-- header comment -->", // 0
      "<section class=\"wrap\">", // 1
      "  <h1>Title</h1>", // 2
      "</section>", // 3
      "", // 4
      "<script lang=\"ts\">", // 5
      "  export function late() {}", // 6 — absolute line 7 (1-based)
      "</script>", // 7
      "", // 8
    ].join("\n");
    const g = extractSvelte(src);
    let line: number | null = null;
    (g.graph as { forEachNode(cb: (id: string, attrs: Record<string, unknown>) => void): void }).forEachNode((_id, attrs) => {
      if (attrs.type === "symbol" && attrs.label === "late") line = Number(attrs.line);
    });
    expect(line).toBe(7);
  });

  test("call edge between script defs works like plain TypeScript", () => {
    const src = [
      "<script lang=\"ts\">", // 0
      "  function helper() {}", // 1
      "  function alpha() { helper(); }", // 2
      "</script>", // 3
      "<span>x</span>", // 4
      "", // 5
    ].join("\n");
    const g = extractSvelte(src);
    expect(calleeNames(g, "alpha")).toEqual(["helper"]);
    expect(callerNames(g, "helper")).toEqual(["alpha"]);
  });

  test("module script block (<script module>) is also extracted", () => {
    const src = [
      "<script module>", // 0
      "  export function modFn() {}", // 1
      "</script>", // 2
      "<script lang=\"ts\">", // 3
      "  export function instFn() {}", // 4
      "</script>", // 5
      "", // 6
    ].join("\n");
    const g = extractSvelte(src);
    const symbols: string[] = [];
    (g.graph as { forEachNode(cb: (id: string, attrs: Record<string, unknown>) => void): void }).forEachNode((_id, attrs) => {
      if (attrs.type === "symbol") symbols.push(String(attrs.label));
    });
    expect(symbols).toContain("modFn");
    expect(symbols).toContain("instFn");
  });

  test("regex fallback: malformed markup (parse throws) still yields script symbols", () => {
    // mismatched tags → svelte/compiler parse() throws → <script> regex fallback
    const src = [
      "<div><span></div></span>", // 0 — malformed root
      "<script>function zed() {}</script>", // 1
      "",
    ].join("\n");
    const g = extractSvelte(src);
    const symbols: string[] = [];
    (g.graph as { forEachNode(cb: (id: string, attrs: Record<string, unknown>) => void): void }).forEachNode((_id, attrs) => {
      if (attrs.type === "symbol") symbols.push(String(attrs.label));
    });
    expect(symbols).toContain("zed");
  });

  test("file with no script block: file node only, no symbols", () => {
    const src = ["<div>", "  <p>hello</p>", "</div>", ""].join("\n");
    const g = extractSvelte(src);
    let fileNode = false;
    let symbolCount = 0;
    (g.graph as { forEachNode(cb: (id: string, attrs: Record<string, unknown>) => void): void }).forEachNode((_id, attrs) => {
      if (attrs.type === "file") fileNode = true;
      if (attrs.type === "symbol") symbolCount++;
    });
    expect(fileNode).toBe(true);
    expect(symbolCount).toBe(0);
  });
});

describe("attributeRow", () => {
  // unit-level span semantics with explicit inclusive spans
  const defs = [
    { name: "outer", kind: "function", line: 1, startLine: 0, endLine: 9 },
    { name: "inner", kind: "function", line: 5, startLine: 4, endLine: 6 },
    { name: "single", kind: "function", line: 20, startLine: 19, endLine: 19 },
  ];

  test("returns null outside every span", async () => {
    const { attributeRow } = await import("./extract");
    expect(attributeRow(defs, 15)).toBeNull();
    expect(attributeRow(defs, -1)).toBeNull();
  });

  test("innermost span wins", async () => {
    const { attributeRow } = await import("./extract");
    expect(attributeRow(defs, 5)?.name).toBe("inner");
    expect(attributeRow(defs, 1)?.name).toBe("outer");
  });

  test("endLine is inclusive", async () => {
    const { attributeRow } = await import("./extract");
    expect(attributeRow(defs, 9)?.name).toBe("outer");
    expect(attributeRow(defs, 19)?.name).toBe("single");
  });
});
