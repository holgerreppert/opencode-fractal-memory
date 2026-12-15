import { tool } from "./define-tool";
import { wrapWithTracking } from "./shared";
import { TOOL_INSTRUCTIONS } from "./tool-instructions";
import { getActiveGraph, ensureBackgroundGraph, buildGraph } from "../application/graph/build";
import { ensureGraphFresh } from "../application/graph/freshness";
import type { CodeGraph } from "../application/graph/graph";
import { analyzeSymbolImpact, analyzeFileImpact } from "../application/refactor/impact";
import { preview, apply, undo, listBackups, clearBackups, type EditOp } from "../application/refactor/safety";
import { memLog } from "../logging";

export type RefactorMode = "impact" | "apply" | "undo" | "backups";

export interface RefactorToolParams {
  mode: RefactorMode;
  symbol?: string;
  file?: string;
  ops?: EditOp[];
  dryRun?: boolean;
  verifyCommand?: string;
  backup?: string;
}

const MAX_OPS = 50;

function hasGraph(graph: CodeGraph | null): graph is CodeGraph {
  return graph !== null && graph.nodeCount() >= 10;
}

/** Same graph-resolution ladder as executeGraphTool (src/tools/graph.ts). */
function resolveGraph(root: string): CodeGraph | null {
  let graph = getActiveGraph();
  if (hasGraph(graph)) return graph;
  ensureBackgroundGraph(root);
  graph = getActiveGraph();
  if (hasGraph(graph)) return graph;
  try {
    return buildGraph(root, 5000).graph;
  } catch {
    return null;
  }
}

export async function executeRefactorTool(params: RefactorToolParams, root?: string): Promise<{
  mode: string;
  [key: string]: unknown;
}> {
  const projectRoot = root ?? process.cwd();

  switch (params.mode) {
    case "impact": {
      if (!params.symbol && !params.file) {
        return { mode: "impact", error: 'either "symbol" or "file" is required' };
      }
      // Freshness gate: blast radius must reflect the current tree.
      await ensureGraphFresh(projectRoot);
      const graph = resolveGraph(projectRoot);
      if (params.symbol) {
        return { mode: "impact", kind: "symbol", ...analyzeSymbolImpact(projectRoot, graph, params.symbol) };
      }
      return { mode: "impact", kind: "file", ...analyzeFileImpact(projectRoot, graph, params.file as string) };
    }

    case "apply": {
      if (!params.ops || params.ops.length === 0) {
        return { mode: "apply", error: '"ops" is required — a non-empty array of {file, find, replace, count?}' };
      }
      if (params.ops.length > MAX_OPS) {
        return { mode: "apply", error: `too many ops (${params.ops.length}) — max ${MAX_OPS} per call, split the batch` };
      }
      // Safety wrapper: dryRun defaults to TRUE — writes need dryRun:false.
      const dryRun = params.dryRun !== false;
      if (dryRun) {
        const result = preview(projectRoot, params.ops);
        return {
          mode: "apply",
          dryRun: true,
          applied: false,
          changes: result.changes.map(c => ({ file: c.file, occurrences: c.occurrences })),
          diff: result.diff,
          errors: result.errors,
          hint: "DRY RUN — nothing written. Re-send with dryRun:false to apply (a backup is created first).",
        };
      }
      const result = await apply(projectRoot, params.ops, {
        dryRun: false,
        verifyCommand: params.verifyCommand,
      });
      return {
        mode: "apply",
        dryRun: false,
        applied: result.applied,
        backup: result.backupDir ? result.backupDir.split("/").pop() : null,
        files: result.files,
        verify: result.verify,
        errors: result.errors,
        ...(result.applied
          ? { hint: `Applied. Undo with refactor(mode="undo", backup="${result.backupDir?.split("/").pop() ?? ""}")` }
          : {}),
      };
    }

    case "undo": {
      const result = undo(projectRoot, params.backup);
      return {
        mode: "undo",
        restored: result.restored,
        errors: result.errors,
        ...(result.restored.length > 0 ? { hint: `Restored ${result.restored.length} file(s) from ${params.backup ?? "latest backup"}` } : {}),
      };
    }

    case "backups": {
      const backups = listBackups(projectRoot);
      if (params.backup === "clear") {
        clearBackups(projectRoot);
        return { mode: "backups", cleared: true, was: backups.length };
      }
      return { mode: "backups", backups, hint: 'undo with refactor(mode="undo") for the newest, or backup=<name> for a specific one' };
    }

    default:
      return {
        mode: params.mode ?? "unknown",
        error: `mode is required. One of: impact, apply, undo, backups (got ${String(params.mode)})`,
      };
  }
}

export function createRefactorTool(root?: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const t: any = tool({
    description: TOOL_INSTRUCTIONS.refactor.description,
    args: {
      mode: tool.schema
        .enum(["impact", "apply", "undo", "backups"])
        .describe(TOOL_INSTRUCTIONS.refactor.args.mode),
      symbol: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.refactor.args.symbol),
      file: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.refactor.args.file),
      ops: tool.schema
        .array(
          tool.schema.object({
            file: tool.schema.string().describe("Project-relative file path"),
            find: tool.schema.string().describe("Literal string to replace (not a regex)"),
            replace: tool.schema.string().describe("Replacement text"),
            count: tool.schema.number().int().positive().optional().describe("Expected occurrences — apply aborts if the live count differs"),
          }),
        )
        .optional()
        .describe(TOOL_INSTRUCTIONS.refactor.args.ops),
      dryRun: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.refactor.args.dryRun),
      verifyCommand: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.refactor.args.verifyCommand),
      backup: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.refactor.args.backup),
    },
    async execute(args: Record<string, unknown>) {
      try {
        const result = await executeRefactorTool(args as unknown as RefactorToolParams, root);
        return { output: JSON.stringify(result, null, 2) };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        memLog("error", "refactor-tool", "Execution failed", { mode: String(args.mode), error: msg });
        return { output: JSON.stringify({ mode: String(args.mode), error: msg }, null, 2) };
      }
    },
  });
  return wrapWithTracking(t, null, "refactor");
}
