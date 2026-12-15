import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import type { CodeGraph } from "./graph";
import { memLog } from "../../logging";

// Types for the wasm-bindgen generated classes
interface WasmProcessResult {
  readonly language: string;
  readonly structure: WasmStructureItem[];
  readonly symbols: WasmSymbolInfo[];
  readonly imports: WasmImportInfo[];
  free(): void;
}

interface WasmStructureItem {
  readonly kind: string;
  readonly name: string | undefined;
  readonly span: WasmSpan;
  readonly children: WasmStructureItem[];
  readonly signature: string | undefined;
  readonly bodySpan: WasmSpan | undefined;
}

interface WasmSymbolInfo {
  readonly name: string;
  readonly kind: string;
  readonly span: WasmSpan;
}

interface WasmImportInfo {
  readonly source: string;
  readonly items: string[];
  readonly isWildcard: boolean;
  readonly alias: string | undefined;
}

interface WasmSpan {
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

/** Flat extraction surface: language passed as a plain string (2.x config quirk hidden here). */
export type WasmModule = {
  process(source: string, lang: string): WasmProcessResult;
};

/**
 * Raw @xberg-io/tree-sitter-language-pack-wasm 2.x module. Breaking change vs
 * 1.x: process() takes a WasmProcessConfig instance — plain objects throw
 * "expected instance of WasmProcessConfig".
 */
export type RawWasmModule = {
  WasmProcessConfig: new (language?: string | null, features?: number[] | null) => { free(): void };
  WasmFeature: { Structure: number; Symbols: number; Imports: number };
  process(source: string, config: { free(): void }): WasmProcessResult;
};

/**
 * Adapt the raw 2.x module to {@link WasmModule}: one WasmProcessConfig per
 * call with structure+symbols+imports (the old plain-object config shape).
 * The config is freed in finally — process() consumes it on success (free
 * then throws a caught "null pointer"), and a pre-consume throw would leak it.
 */
export function wrapWasmModule(raw: RawWasmModule): WasmModule {
  if (!raw || typeof raw.process !== "function" || typeof raw.WasmProcessConfig !== "function" || !raw.WasmFeature) {
    throw new Error(`invalid language-pack module: ${raw ? "missing process()/WasmProcessConfig()/WasmFeature" : "null/undefined"}`);
  }
  return {
    process(source, lang) {
      const cfg = new raw.WasmProcessConfig(lang, [
        raw.WasmFeature.Structure,
        raw.WasmFeature.Symbols,
        raw.WasmFeature.Imports,
      ]);
      try {
        return raw.process(source, cfg);
      } finally {
        try {
          cfg.free();
        } catch {
          /* already consumed by process() */
        }
      }
    },
  };
}

const EXT_TO_LANG: Record<string, string> = {
  ".ts": "typescript", ".tsx": "tsx", ".mts": "typescript", ".cts": "typescript",
  ".js": "javascript", ".jsx": "jsx", ".mjs": "javascript", ".cjs": "javascript",
  ".py": "python", ".pyi": "python",
  ".rs": "rust", ".go": "go", ".java": "java",
  ".rb": "ruby", ".php": "php",
  ".c": "c", ".h": "c", ".cpp": "cpp", ".hpp": "cpp",
  ".cs": "c-sharp", ".swift": "swift",
  ".kt": "kotlin", ".kts": "kotlin", ".scala": "scala",
  ".sh": "bash", ".bash": "bash", ".zsh": "bash",
  ".lua": "lua", ".dart": "dart", ".zig": "zig",
  ".sql": "sql", ".r": "r",
  ".ex": "elixir", ".exs": "elixir",
  ".hs": "haskell", ".tf": "hcl",
  ".proto": "protobuf", ".toml": "toml",
  ".vue": "vue", ".svelte": "svelte", ".astro": "astro",
};

const WASM_LANGS = new Set([
  "bash", "c", "cpp", "csharp", "css", "dockerfile", "elixir", "erlang",
  "go", "haskell", "html", "java", "javascript", "json", "kotlin", "lua",
  "markdown", "php", "python", "ruby", "rust", "scala", "shell", "sql",
  "svelte", "swift", "toml", "tsx", "typescript", "vue", "yaml", "zig",
]);

function langFromExt(filePath: string): string | null {
  const base = filePath.split("/").pop() ?? filePath;
  if (base.includes(".")) {
    const dot = base.lastIndexOf(".");
    if (dot !== -1) {
      const ext = base.slice(dot).toLowerCase();
      const lang = EXT_TO_LANG[ext];
      if (lang && WASM_LANGS.has(lang)) return lang;
    }
  }
  return null;
}

function extractModulePath(text: string): string | null {
  const m = text.match(/from\s+["']([^"']+)["']/);
  if (m?.[1]) return m[1];
  const rm = text.match(/require\(["']([^"']+)["']\)/);
  if (rm?.[1]) return rm[1];
  const pm = text.match(/^(?:from\s+)?(\S+)\s+(?:import\b)/);
  if (pm?.[1] && pm[1] !== "import") {
    // Python: import os, import numpy as np
    return null;
  }
  // Python: import os (the source IS the module name)
  if (text.startsWith("import ")) {
    const parts = text.slice(7).trim().split(/\s+/);
    return parts[0] || null;
  }
  return null;
}

const RESOLVE_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
const INDEX_EXTS = [".ts", ".tsx", ".js"];

/**
 * Resolve a relative/absolute import specifier to an absolute file path that
 * matches how `findCodeFiles` names graph file nodes (absolute + extension).
 * Tries the literal path first (spec already has an extension), then common
 * code extensions, then directory index files. Returns null when nothing
 * exists on disk — callers must skip the edge rather than create a phantom
 * `file::./relative` node (the old behaviour that broke dependents/imports).
 */
function resolveImportPath(fromFile: string, spec: string): string | null {
  const base = spec.startsWith("/") ? spec : join(dirname(fromFile), spec);
  const candidates: string[] = [base];
  if (!extname(base)) {
    for (const ext of RESOLVE_EXTS) candidates.push(base + ext);
    for (const ext of INDEX_EXTS) candidates.push(join(base, `index${ext}`));
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      // unreadable candidate — try the next one
    }
  }
  return null;
}

interface FlatDef {
  name: string;
  kind: string;
  line: number;
}

// Only top-level declarations (depth 0) become symbols. Nested arrow functions /
// callbacks are reported by tree-sitter with their parameter name (e.g.
// `.some(p => …)` → name "p"), which pollutes the graph with single-letter
// noise like `Function l [line 5]`.
export function flattenStructure(items: WasmStructureItem[], depth: number, out: FlatDef[]): void {
  for (const item of items) {
    if (item.name && depth === 0) {
      out.push({ name: item.name, kind: item.kind, line: item.span.startLine + 1 });
    }
    if (item.children && item.children.length > 0) {
      flattenStructure(item.children, depth + 1, out);
    }
  }
}

function extractRegexCallees(source: string, localNames: Set<string>): Set<string> {
  const callees = new Set<string>();
  const re = /([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g;
  const skip = new Set([
    "if", "for", "while", "switch", "catch", "function", "class",
    "typeof", "instanceof", "new", "delete", "void", "return", "throw",
    "yield", "await", "import", "export", "super", "this",
  ]);
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const name = m[1];
    if (name && !skip.has(name) && localNames.has(name)) {
      callees.add(name);
    }
  }
  return callees;
}

function extractRegexTypes(source: string, localNames: Set<string>): Set<string> {
  const types = new Set<string>();
  const re = /\b([A-Z][a-zA-Z0-9_$]*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const name = m[1];
    if (name && localNames.has(name)) {
      types.add(name);
    }
  }
  return types;
}

let _extTotal = 0;
let _extNoLang = 0;
let _extProcessFailed = 0;
let _extUnsupported = 0;
let _extSuccess = 0;

export function extractFile(
  filePath: string,
  content: string,
  wasmMod: WasmModule,
  graph: CodeGraph,
): void {
  _extTotal++;
  const lang = langFromExt(filePath);
  if (!lang) {
    _extNoLang++;
    graph.addFile(filePath);
    return;
  }

  const fileId = graph.addFile(filePath);

  let result: WasmProcessResult | undefined;
  try {
    result = wasmMod.process(content, lang);
  } catch (err) {
    _extProcessFailed++;
    // Diagnose WASM poison: log the exact file + error so a corrupting file
    // (e.g. a huge/minified bundle → "Out of bounds memory access") is
    // identifiable. After such a failure EVERY later process() call fails
    // with "Unreachable code should not be executed" (dead singleton runtime).
    memLog("warn", "graph", "extract process failed", {
      file: filePath,
      lang,
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      processFailedTotal: _extProcessFailed,
    });
    return;
  }

  const defs: FlatDef[] = [];
  flattenStructure(result.structure, 0, defs);

  for (const sym of result.symbols) {
    if (sym.name && !defs.some(d => d.name === sym.name)) {
      defs.push({ name: sym.name, kind: sym.kind, line: sym.span.startLine + 1 });
    }
  }

  for (const d of defs) {
    const symId = graph.addSymbol(filePath, d.name, d.kind, d.line);
    graph.addEdge(symId, fileId, "defined_in");
  }

  const localNames = new Set(defs.map(d => d.name));
  const callees = extractRegexCallees(content, localNames);
  const types = extractRegexTypes(content, localNames);

  // Callees/types are filtered to localNames above, so they always reference an
  // existing def. Look them up and reuse the def node — creating placeholder
  // symbols with kind "unknown" / line 0 pollutes the graph (and the read
  // preamble) with duplicate nodes like `unknown hasGraph [line 0]`.
  const defByName = new Map(defs.map(d => [d.name, d]));

  for (const d of defs) {
    const fromId = graph.addSymbol(filePath, d.name, d.kind, d.line);
    for (const callee of callees) {
      if (callee !== d.name) {
        const target = defByName.get(callee);
        if (!target) continue;
        const toId = graph.addSymbol(filePath, target.name, target.kind, target.line);
        graph.addCall(fromId, toId);
      }
    }
    for (const t of types) {
      if (t !== d.name) {
        const target = defByName.get(t);
        if (!target) continue;
        const toId = graph.addSymbol(filePath, target.name, target.kind, target.line);
        graph.addReferences(fromId, toId);
      }
    }
  }

  for (const imp of result.imports) {
    const source = extractModulePath(imp.source);
    if (!source || (!source.startsWith(".") && !source.startsWith("/"))) continue;
    const resolved = resolveImportPath(filePath, source);
    if (!resolved) continue; // unresolvable (bare/missing) — no phantom node
    const importeeId = graph.addFile(resolved);
    // File→file edge: getFileContext reads out-edges of the file node for
    // `imports` and in-edge sources of type "file" for `dependents`. The old
    // symbol→file shape with an unresolved relative id matched neither, so
    // both relations always returned [] (and graph-edit-check never fired).
    graph.addImport(fileId, importeeId);
  }

  _extSuccess++;
  try {
    result.free();
  } catch {
    // cleanup failure — ignore
  }
}

export function extractFromFile(filePath: string, graph: CodeGraph, wasmMod: WasmModule): void {
  let content: string;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch {
    return;
  }
  if (content.length < 100) return;
  extractFile(filePath, content, wasmMod, graph);
}

export { langFromExt, EXT_TO_LANG };
