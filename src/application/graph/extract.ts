import { Buffer } from "node:buffer";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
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

/** One AST reference site: 0-based row + resolved name (callee or type). */
export interface RefSite {
  readonly row: number;
  readonly name: string;
}

/** Call/type sites collected by a single AST walk of one source file. */
export interface RefSites {
  readonly calls: RefSite[];
  readonly types: RefSite[];
}

/** Flat extraction surface: language passed as a plain string (2.x config quirk hidden here). */
export type WasmModule = {
  process(source: string, lang: string): WasmProcessResult;
  /** AST-derived call/type sites; null when the walk fails or the module exposes no parser. */
  walkRefs?(source: string, lang: string): RefSites | null;
};

/**
 * Minimal structural view of the wasm-bindgen AST handles used by walkRefs.
 * Only the members the walk touches — the real classes carry free()/dispose
 * and copy helpers on top of these.
 */
interface RawWasmNode {
  kind(): string;
  childCount(): number;
  child(index: number): RawWasmNode | undefined;
  namedChild(index: number): RawWasmNode | undefined;
  childByFieldName(name: string): RawWasmNode | undefined;
  startPosition(): { row: number };
  byteRange(): { start: number; end: number };
}

interface RawWasmTree {
  rootNode(): RawWasmNode;
  free(): void;
}

interface RawWasmParser {
  setLanguage(name: string): void;
  parse(source: string): RawWasmTree | undefined;
  free(): void;
}

/**
 * Raw @xberg-io/tree-sitter-language-pack-wasm 2.x module. Breaking change vs
 * 1.x: process() takes a WasmProcessConfig instance — plain objects throw
 * "expected instance of WasmProcessConfig".
 */
export type RawWasmModule = {
  WasmProcessConfig: new (language?: string | null, features?: number[] | null) => { free(): void };
  WasmFeature: { Structure: number; Symbols: number; Imports: number };
  process(source: string, config: { free(): void }): WasmProcessResult;
  /** Class object with static new() — the TS constructor is private (d.ts:734). `new:` is a property named "new", not a construct signature. */
  WasmParser?: { new: () => RawWasmParser };
};

// --- AST reference walk -------------------------------------------------------
// Call-ish node kinds across grammars. Includes new-expressions (TS
// `new_expression`, Java/PHP `object_creation_expression`) for parity with the
// old regex pass, which matched `new Foo(`. Elixir caveat: `def`/`defp` are
// ordinary `call` nodes there, but their callee text (`def`) never matches a
// local def name, so the localNames filter drops definition-shaped calls.
const CALL_KIND_RE = /call|invoke|invocation|new_expression|creation_expression/;

// Callee field names by grammar priority (TS/Python/Go/Rust/C: function;
// Java/PHP member: name; Ruby: method; Elixir: target; new-expressions:
// constructor/type). Grammars without field names fall back to namedChild(0).
const CALLEE_FIELDS = ["function", "callee", "constructor", "target", "name", "method", "type"];

// Last identifier of the callee text: `service.run` → `run`, `A::b` → `b`,
// `println!` → `println`. Non-name callees (e.g. `foo()`) fail → site skipped.
const LAST_IDENT_RE = /([A-Za-z_$][A-Za-z0-9_$]*)\s*[!?]*$/;

function calleeName(node: RawWasmNode, textOf: (n: RawWasmNode) => string): string | null {
  let target: RawWasmNode | undefined;
  for (const field of CALLEE_FIELDS) {
    target = node.childByFieldName(field);
    if (target) break;
  }
  // Grammars without field names on calls (e.g. Kotlin call_expression):
  // the callee is the first named child.
  target ??= node.namedChild(0);
  if (!target) return null;
  return LAST_IDENT_RE.exec(textOf(target))?.[1] ?? null;
}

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
    walkRefs(source, lang) {
      if (!raw.WasmParser) return null;
      let parser: RawWasmParser | undefined;
      let tree: RawWasmTree | undefined;
      try {
        parser = raw.WasmParser.new();
        parser.setLanguage(lang);
        tree = parser.parse(source);
        if (!tree) return null;
        const bytes = Buffer.from(source, "utf8");
        const calls: RefSite[] = [];
        const types: RefSite[] = [];
        const textOf = (node: RawWasmNode): string => {
          const range = node.byteRange();
          return bytes.subarray(range.start, range.end).toString("utf8");
        };
        // Iterative walk (explicit stack): minified/deep files can nest beyond
        // a safe recursion depth. Children pushed in reverse to keep source
        // order. Handles rely on wasm-bindgen FinalizationRegistry for GC;
        // only the tree/parser are freed explicitly (nodes ref the tree).
        const stack: RawWasmNode[] = [tree.rootNode()];
        while (stack.length > 0) {
          const node = stack.pop();
          if (!node) continue;
          const kind = node.kind();
          if (kind === "type_identifier") {
            const name = textOf(node);
            if (name) types.push({ row: node.startPosition().row, name });
          } else if (CALL_KIND_RE.test(kind)) {
            const name = calleeName(node, textOf);
            if (name) calls.push({ row: node.startPosition().row, name });
          }
          for (let i = node.childCount() - 1; i >= 0; i--) {
            const child = node.child(i);
            if (child) stack.push(child);
          }
        }
        return { calls, types };
      } catch (err) {
        memLog("warn", "graph", "walkRefs failed", {
          lang,
          error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        });
        return null;
      } finally {
        try {
          tree?.free();
        } catch {
          /* already freed */
        }
        try {
          parser?.free();
        } catch {
          /* already freed */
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

export interface FlatDef {
  name: string;
  kind: string;
  /** 1-based line for graph.addSymbol. */
  line: number;
  /** 0-based inclusive start row — span attribution of AST reference sites. */
  startLine: number;
  /** 0-based inclusive end row — WASM Span.endLine is the row of the last byte. */
  endLine: number;
}

// Symbols = top-level declarations (depth 0) + methods of a class
// (Method directly under a Class item). Class methods have real names and are
// the anchors for member-call edges (`this.doThing()` had no source symbol
// before, so those edges were silently dropped). Everything else stays
// excluded: nested arrow functions / callbacks are reported by tree-sitter
// with their parameter name (e.g. `.some(p => …)` → name "p"), which would
// pollute the graph with single-letter noise like `Function l [line 5]`, and
// Interface members have no bodies to anchor — including them resurrects the
// old interface-sourced bipartite-edges bug.
export function flattenStructure(
  items: WasmStructureItem[],
  depth: number,
  out: FlatDef[],
  parentKind?: string,
): void {
  for (const item of items) {
    const isClassMethod = parentKind === "Class" && item.kind === "Method";
    if (item.name && (depth === 0 || isClassMethod)) {
      out.push({
        name: item.name,
        kind: item.kind,
        line: item.span.startLine + 1,
        startLine: item.span.startLine,
        endLine: item.span.endLine,
      });
    }
    if (item.children && item.children.length > 0) {
      flattenStructure(item.children, depth + 1, out, item.kind);
    }
  }
}

/**
 * Attribute an AST reference site (0-based row) to the def whose span contains
 * it — innermost (smallest) span wins. Spans are inclusive on both ends
 * (verified empirically against the WASM API: Span.endLine is the row of the
 * last byte). Returns null for sites outside every def (module top-level
 * statements) — the module initializer is not a symbol.
 */
export function attributeRow(defs: readonly FlatDef[], row: number): FlatDef | null {
  let best: FlatDef | null = null;
  for (const d of defs) {
    if (d.startLine <= row && row <= d.endLine) {
      if (!best || d.endLine - d.startLine < best.endLine - best.startLine) best = d;
    }
  }
  return best;
}

// --- Svelte script-block extraction -------------------------------------------
// The language pack's svelte grammar leaves <script> content as raw text
// (tree-sitter injections are host-level, never applied by WASM process() —
// even WasmProcessConfig.default() yields structure/symbols/imports [] with
// errorCount 0), so .svelte files contributed 0 symbols and 0 edges. Instead:
// locate the instance/module script blocks with a real Svelte parser
// (svelte/compiler), mask everything outside those regions to spaces
// PRESERVING newlines (line numbers stay absolute — no offset math), and run
// the existing TypeScript grammar on the masked source. The template markup,
// directives and expressions are intentionally NOT part of that TS tree.

interface ScriptRegion {
  /** inclusive UTF-16 offset into the original file */
  start: number;
  /** exclusive UTF-16 offset into the original file */
  end: number;
}

type SvelteParseFn = (source: string, options?: { modern?: boolean }) => unknown;

let _svelteParse: SvelteParseFn | null | undefined;

/** Lazy cached loader — svelte/compiler costs ~180 ms to import and extract.ts
 *  loads in opencode's main process (only batch-worker/mgmt ever extract). */
function svelteParseFn(): SvelteParseFn | null {
  if (_svelteParse !== undefined) return _svelteParse;
  try {
    const req = createRequire(import.meta.url);
    const mod = req("svelte/compiler") as { parse?: SvelteParseFn };
    _svelteParse = typeof mod.parse === "function" ? mod.parse : null;
  } catch {
    _svelteParse = null;
  }
  return _svelteParse;
}

/** Script regions of a Svelte component: [instance, module] content offsets.
 *  Primary: svelte/compiler parse() (modern) → estree content.start/end (JS
 *  string indices — mask via slice). Fallback when parse throws (mismatched
 *  tags / unclosed attr / unclosed script / garbage root — benign directives
 *  do NOT throw): a plain <script>…</script> regex. Returns [] for a component
 *  with no script block (callers skip gracefully). */
export function svelteScriptRegions(content: string): ScriptRegion[] {
  const parse = svelteParseFn();
  if (parse) {
    try {
      const root = parse(content, { modern: true }) as {
        instance?: { content?: { start?: number; end?: number } } | null;
        module?: { content?: { start?: number; end?: number } } | null;
      };
      const regions: ScriptRegion[] = [];
      for (const script of [root?.instance, root?.module]) {
        const c = script?.content;
        if (typeof c?.start === "number" && typeof c?.end === "number" && c.end > c.start) {
          regions.push({ start: c.start, end: c.end });
        }
      }
      regions.sort((a, b) => a.start - b.start); // source order (instance may follow module)
      return regions;
    } catch {
      // malformed markup — fall through to the regex fallback
    }
  }
  const regions: ScriptRegion[] = [];
  const re = /<script[^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const body = m[1] ?? "";
    const openTagLen = m[0].length - body.length - "</script>".length;
    const start = m.index + openTagLen;
    regions.push({ start, end: start + body.length });
  }
  return regions;
}

/** Replace every char outside the script regions with a space, keeping \n —
 *  so tree-sitter line numbers stay absolute to the original .svelte file. */
export function maskOutsideRegions(content: string, regions: ScriptRegion[]): string {
  if (regions.length === 0) return "";
  const sorted = [...regions].sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let pos = 0;
  const blank = (s: string): string => s.replace(/[^\n]/g, " ");
  for (const r of sorted) {
    if (r.start > pos) parts.push(blank(content.slice(pos, r.start)));
    parts.push(content.slice(Math.max(pos, r.start), r.end));
    pos = Math.max(pos, r.end);
  }
  if (pos < content.length) parts.push(blank(content.slice(pos)));
  return parts.join("");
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

  // .svelte: bypass the pack's svelte grammar (raw-text <script> → 0 symbols)
  // by masking the file down to its script blocks and parsing as TypeScript.
  let source = content;
  let effectiveLang = lang;
  if (lang === "svelte") {
    const regions = svelteScriptRegions(content);
    if (regions.length === 0) {
      // no <script> block — file node only, nothing extractable
      return;
    }
    source = maskOutsideRegions(content, regions);
    effectiveLang = "typescript";
  }

  let result: WasmProcessResult | undefined;
  try {
    result = wasmMod.process(source, effectiveLang);
  } catch (err) {
    _extProcessFailed++;
    // Diagnose WASM poison: log the exact file + error so a corrupting file
    // (e.g. a huge/minified bundle → "Out of bounds memory access") is
    // identifiable. After such a failure EVERY later process() call fails
    // with "Unreachable code should not be executed" (dead singleton runtime).
    memLog("warn", "graph", "extract process failed", {
      file: filePath,
      lang: effectiveLang,
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      processFailedTotal: _extProcessFailed,
    });
    return;
  }

  const defs: FlatDef[] = [];
  flattenStructure(result.structure, 0, defs);

  for (const sym of result.symbols) {
    if (sym.name && !defs.some(d => d.name === sym.name)) {
      defs.push({
        name: sym.name,
        kind: sym.kind,
        line: sym.span.startLine + 1,
        startLine: sym.span.startLine,
        endLine: sym.span.endLine,
      });
    }
  }

  for (const d of defs) {
    const symId = graph.addSymbol(filePath, d.name, d.kind, d.line);
    graph.addEdge(symId, fileId, "defined_in");
  }

  const defByName = new Map(defs.map(d => [d.name, d]));

  // AST-based reference sites: each site is attributed to the def whose span
  // contains its row (innermost wins). The old regex pass had no position
  // information, so it drew a complete bipartite graph — every def appeared as
  // a caller of every callee/type in the file. Callees/types stay filtered to
  // local defs, so every edge targets an existing node (no unknown/line-0
  // placeholders); addEdge dedupes by source→relation→target key. Sites
  // outside every def (attributeRow → null) are skipped — the module
  // initializer is not a symbol. A module whose walkRefs is absent (mocks,
  // parser-less builds) simply gets no call/reference edges.
  const sites = typeof wasmMod.walkRefs === "function" ? wasmMod.walkRefs(source, effectiveLang) : null;
  if (sites) {
    const emit = (site: RefSite, relate: (from: string, to: string) => void): void => {
      const caller = attributeRow(defs, site.row);
      if (!caller) return;
      const target = defByName.get(site.name);
      if (!target || target.name === caller.name) return;
      const fromId = graph.addSymbol(filePath, caller.name, caller.kind, caller.line);
      const toId = graph.addSymbol(filePath, target.name, target.kind, target.line);
      relate(fromId, toId);
    };
    for (const site of sites.calls) emit(site, (from, to) => graph.addCall(from, to));
    for (const site of sites.types) emit(site, (from, to) => graph.addReferences(from, to));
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
