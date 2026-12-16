/**
 * Refactor impact analysis (read-only, Phase 1 of the refactoring tools).
 *
 * Answers "what breaks if I change this?" for a symbol or a file, from two
 * sources that complement each other:
 *
 *   1. The code graph — def-level topology (definitions, graph callers,
 *      file dependents/imports). Cheap, but occurrence-blind: edges carry no
 *      positions and same-file call edges are regex-inferred.
 *   2. A textual word-boundary scan over code files — exact occurrence sites
 *      (file + line), which the graph never stored. Unclassified (a hit may
 *      be a call, a string, a comment) — classification is the Tier-2 tree
 *      walk added with the rename mode, not here.
 *
 * Deliberately read-only: this mode never touches files. The safety wrapper
 * (safety.ts) owns every mutation.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CodeGraph } from "../graph/graph";
import { callers, getFileContext, searchNodes } from "../graph/query";
import { findCodeFiles } from "../graph/detect";

/** Max occurrence lines listed per file (count is always exact). */
const MAX_LINES_PER_FILE = 10;
/** Max files reported in either occurrence/importer list. */
const MAX_REPORTED_FILES = 50;
/** Safety cap on the textual scan (findCodeFiles already caps files at 1MB). */
const MAX_SCAN_FILES = 3000;

export type RiskLevel = "low" | "medium" | "high";

export interface SymbolDefinition {
  file: string;
  line: number;
  kind: string;
}

export interface OccurrenceFile {
  file: string;
  count: number;
  /** First line numbers (capped at MAX_LINES_PER_FILE); count is authoritative. */
  lines: number[];
}

export interface SymbolImpact {
  symbol: string;
  definitions: SymbolDefinition[];
  /** Caller definitions from the graph (same-file, regex-inferred edges). */
  graphCallers: SymbolDefinition[];
  textualOccurrences: OccurrenceFile[];
  totalOccurrences: number;
  filesTouched: number;
  exported: boolean;
  risk: RiskLevel;
  notes: string[];
}

export interface ImporterSite {
  file: string;
  line: number;
  specifier: string;
}

export interface FileImpact {
  file: string;
  exists: boolean;
  symbols: { name: string; kind: string; line: number }[];
  /** Graph: files that import this file. */
  dependents: string[];
  /** Graph: files this file imports. */
  imports: string[];
  /** Textual: import/require statements whose specifier resolves to this file. */
  textualImporters: ImporterSite[];
  risk: RiskLevel;
  notes: string[];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Word-boundary match for identifiers that may contain `$` (JS) or `_`. */
function wordBoundaryRegex(name: string): RegExp {
  const e = escapeRegExp(name);
  return new RegExp(`(?<![\\w$])${e}(?![\\w$])`, "g");
}

function pushNote(notes: string[], note: string): void {
  if (!notes.includes(note)) notes.push(note);
}

/** Filename without directories or extension: `src/a/util.ts` → `util`. */
function basenameStem(p: string): string {
  const base = p.split("/").pop() ?? p;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

/**
 * Which risk heuristics apply, shared by symbol and file verdicts.
 * Conservative on purpose: ambiguity and cross-file reach raise risk, and
 * "nothing references this" is reported as an opportunity, not safety.
 */
function classifyRisk(input: {
  ambiguousDefs: boolean;
  filesTouched: number;
  totalOccurrences: number;
  exported: boolean;
}): { risk: RiskLevel; notes: string[] } {
  const notes: string[] = [];
  let risk: RiskLevel = "low";

  if (input.ambiguousDefs) {
    risk = "high";
    pushNote(notes, "same name defined in multiple files — verify which symbol is the real target before renaming");
  }
  if (input.totalOccurrences === 0) {
    pushNote(notes, "no textual occurrences — dead-code candidate (confirm no dynamic/re-exported use)");
    return { risk: "low", notes };
  }
  if (input.filesTouched >= 2) {
    risk = risk === "high" ? "high" : "medium";
    pushNote(notes, `cross-file: ${input.filesTouched} files affected`);
  }
  if (input.exported && input.filesTouched >= 2) {
    risk = "high";
    pushNote(notes, "exported — external consumers may reference it beyond this scan");
  }
  if (input.totalOccurrences > 50) {
    if (risk === "low") risk = "medium";
    pushNote(notes, `high-usage symbol (${input.totalOccurrences} occurrences) — prefer dry-run preview first`);
  }
  return { risk, notes };
}

/** Export detection: textual `export …name` or `export { name }` in the defining files. */
function isExported(root: string, name: string, files: string[]): boolean {
  const re = new RegExp(
    `^\\s*export\\s+(?:default\\s+)?(?:async\\s+)?(?:function|class|const|let|var|interface|type|enum)\\s+${escapeRegExp(name)}\\b|^\\s*export\\s*\\{[^}]*\\b${escapeRegExp(name)}\\b[^}]*\\}`,
    "m",
  );
  for (const f of files) {
    let text: string;
    try {
      text = readFileSync(join(root, f), "utf-8");
    } catch {
      continue;
    }
    if (re.test(text)) return true;
  }
  return false;
}

/**
 * Textual word-boundary occurrences of `name` across the project.
 * Returns per-file counts + capped line numbers (exact count, capped list).
 */
export function scanOccurrences(root: string, name: string): OccurrenceFile[] {
  const re = wordBoundaryRegex(name);
  const out: OccurrenceFile[] = [];
  const files = findCodeFiles(root).slice(0, MAX_SCAN_FILES);
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    if (!text.includes(name)) continue;
    const lines: number[] = [];
    let count = 0;
    const rawLines = text.split("\n");
    for (let i = 0; i < rawLines.length; i++) {
      re.lastIndex = 0;
      const hits = rawLines[i]?.match(re);
      if (hits) {
        count += hits.length;
        if (lines.length < MAX_LINES_PER_FILE) lines.push(i + 1);
      }
    }
    if (count > 0 && out.length < MAX_REPORTED_FILES) {
      out.push({ file, count, lines });
    }
  }
  out.sort((a, b) => b.count - a.count);
  return out;
}

export function analyzeSymbolImpact(root: string, graph: CodeGraph | null, symbol: string): SymbolImpact {
  const notes: string[] = [];

  // Definitions: exact label match on graph symbol nodes (searchNodes is
  // substring-based, so filter — a "user" query must not return "userService").
  const defs: SymbolDefinition[] = [];
  if (graph) {
    for (const n of searchNodes(graph, symbol)) {
      if (n.label === symbol && n.type === "symbol") {
        defs.push({ file: n.file ?? "", line: n.line ?? 0, kind: n.kind ?? "unknown" });
      }
    }
    if (defs.length === 0) pushNote(notes, "no graph definition found (file may not be indexed yet)");
  } else {
    pushNote(notes, "code graph unavailable — definitions/callers skipped, textual scan only");
  }

  const graphCallers: SymbolDefinition[] = graph
    ? callers(graph, symbol)
        .map(c => ({ file: c.caller.file, line: c.caller.line ?? 0, kind: c.caller.kind ?? "unknown" }))
        .slice(0, MAX_REPORTED_FILES)
    : [];
  if (graph && graphCallers.length > 0) {
    pushNote(notes, "graph callers are same-file, regex-inferred — treat as a hint, textual occurrences are ground truth");
  }

  const textualOccurrences = scanOccurrences(root, symbol);
  const totalOccurrences = textualOccurrences.reduce((s, o) => s + o.count, 0);
  const filesTouched = textualOccurrences.length;

  const defFiles = [...new Set(defs.map(d => d.file).filter(Boolean))];
  const exported = defFiles.length > 0 && isExported(root, symbol, defFiles);

  const ambiguousDefs = new Set(defFiles).size > 1;
  const { risk, notes: riskNotes } = classifyRisk({ ambiguousDefs, filesTouched, totalOccurrences, exported });
  for (const n of riskNotes) pushNote(notes, n);

  return {
    symbol,
    definitions: defs,
    graphCallers,
    textualOccurrences,
    totalOccurrences,
    filesTouched,
    exported,
    risk,
    notes,
  };
}

/**
 * Does an import specifier point at `targetPath`? Compares extension-less
 * suffixes so `../graph/detect`, `./detect` and `graph/detect` all match
 * `src/application/graph/detect.ts`, while `detectLanguage` does not.
 */
export function specifierMatchesTarget(specifier: string, targetPath: string): boolean {
  // Bare single-segment specifiers are module imports ("react", "fs") — never
  // project files. Multi-segment bare paths ("src/utils/x") are path-alias
  // style and allowed; ./, ../ and / are all relative/absolute forms.
  if (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.includes("/")) return false;
  const norm = (s: string): string => {
    let p = s.replace(/\\/g, "/");
    p = p.replace(/^(\.\/)+/, ""); // leading ./ segments
    p = p.replace(/^(\.\.\/)+/, ""); // leading ../ segments (suffix match does the rest)
    p = p.replace(/^\//, ""); // project-root absolute → root-relative
    p = p.replace(/\.[^./]+$/, ""); // extension
    p = p.replace(/\/index$/, ""); // index suffix
    return p;
  };
  const spec = norm(specifier);
  const target = norm(targetPath);
  if (!spec || !target) return false;
  return spec === target || target.endsWith(`/${spec}`) || spec.endsWith(`/${target}`);
}

const IMPORT_RE = /(?:from\s*|require\s*\(\s*|import\s*\(\s*|import\s+)(["'`])([^"'`]+)\1/g;

/** Files whose import/require statements reference `targetPath`, with line numbers. */
export function scanImporters(root: string, targetPath: string): ImporterSite[] {
  const out: ImporterSite[] = [];
  const files = findCodeFiles(root).slice(0, MAX_SCAN_FILES);
  for (const file of files) {
    if (file.endsWith(targetPath.replace(/^\.\//, ""))) continue; // self-reference
    let text: string;
    try {
      text = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    if (!text.includes(basenameStem(targetPath))) continue; // cheap prefilter on basename (extension-less: imports rarely spell the ext)
    const rawLines = text.split("\n");
    for (let i = 0; i < rawLines.length; i++) {
      IMPORT_RE.lastIndex = 0;
      const line = rawLines[i] ?? "";
      let m: RegExpExecArray | null;
      while ((m = IMPORT_RE.exec(line)) !== null) {
        const spec = m[2];
        if (spec && specifierMatchesTarget(spec, targetPath)) {
          out.push({ file, line: i + 1, specifier: spec });
          break; // one site per line is enough
        }
      }
      if (out.length >= MAX_REPORTED_FILES) return out;
    }
  }
  return out;
}

export function analyzeFileImpact(root: string, graph: CodeGraph | null, filePath: string): FileImpact {
  const notes: string[] = [];
  const normalized = filePath.replace(/^\.\//, "");

  let exists = false;
  try {
    // resolve() accepts both project-relative and absolute input — the old
    // `${root}/${normalized}` concat broke on absolute paths.
    readFileSync(resolve(root, normalized), "utf-8");
    exists = true;
  } catch {
    exists = false;
  }
  if (!exists) pushNote(notes, "file not found on disk — path may be wrong or it was moved/deleted");

  const context = graph ? getFileContext(graph, normalized, root) : null;
  if (!graph) pushNote(notes, "code graph unavailable — dependents/imports skipped, textual scan only");
  else if (!context) pushNote(notes, "file not in graph (not indexed yet) — dependents/imports may be incomplete");

  const symbols = context?.symbols ?? [];
  const dependents = context?.dependents ?? [];
  const imports = context?.imports ?? [];
  const textualImporters = scanImporters(root, normalized);

  const filesTouched = new Set([...dependents, ...textualImporters.map(i => i.file)]).size;
  const { risk, notes: riskNotes } = classifyRisk({
    ambiguousDefs: false,
    filesTouched,
    totalOccurrences: textualImporters.length,
    exported: false,
  });
  for (const n of riskNotes) pushNote(notes, n);
  // Compare against zero only: getFileContext caps dependents at 5, so a >
  // comparison would false-warn on large fan-in. Zero graph dependents while
  // the scan finds real importers means the graph has no import edges for
  // this file — stale or partial.
  if (textualImporters.length > 0 && dependents.length === 0) {
    pushNote(notes, "textual scan found importers but the graph has none — graph is stale or partial; trust the scan");
  }

  return {
    file: normalized,
    exists,
    symbols,
    dependents,
    imports,
    textualImporters,
    risk,
    notes,
  };
}
