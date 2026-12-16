import type { MemConfig } from "../../infrastructure/config/config";
import { getActiveGraph } from "../../application/graph/build";
import { ensureGraphFresh } from "../../application/graph/freshness";
import { getFileContext } from "../../application/graph/query";
import { extractSkeleton } from "../../application/skeletonize";
import { injectionMarker, recordInjection } from "../../application/injection-visibility";
import { writeGraphLog } from "../../logging";
import type { PluginHooks, ToolAfterEvent } from "./types";

function hasGraph(graph: ReturnType<typeof getActiveGraph>): graph is NonNullable<ReturnType<typeof getActiveGraph>> {
  return graph !== null && graph.nodeCount() >= 10;
}

export function createGraphContextHandler(config: MemConfig, directory?: string): PluginHooks {
  const graphConfig = config.graph;
  if (!graphConfig?.enabled) return {};

  const autoSkeletonMinLines = graphConfig.autoSkeletonizeMinLines;
  const maxFiles = graphConfig.maxFiles ?? 5000;

  return {
    "tool.execute.after": async (event: ToolAfterEvent) => {
      const input = event as unknown as { tool?: string; args?: { filePath?: string; offset?: number } };
      if (input.tool !== "read") return;

      const filePath = input.args?.filePath;
      if (!filePath) return;

      if (input.args?.offset) return;

      const out = event as unknown as { output?: string };
      const raw = typeof out.output === "string" ? out.output : "";
      if (!raw) return;

      let preamble = "";

      // Freshness gate: shell mutations may have drifted the graph since it
      // was built — hash-diff catch-up before serving context (no-op when clean).
      await ensureGraphFresh(directory, maxFiles);

      const graph = getActiveGraph();
      if (hasGraph(graph)) {
        const context = getFileContext(graph, filePath, directory);
        if (context) {
          const graphLines: string[] = [];
          if (context.imports.length > 0) {
            graphLines.push("# imports:");
            for (const imp of context.imports.slice(0, 10)) {
              graphLines.push(`#   ${imp}`);
            }
          }
          if (context.symbols.length > 0) {
            graphLines.push("# symbols:");
            for (const sym of context.symbols.slice(0, 15)) {
              graphLines.push(`#   ${sym.kind} ${sym.name} [line ${sym.line}]`);
            }
          }
          if (context.dependents.length > 0) {
            graphLines.push("# depended on by:");
            for (const dep of context.dependents.slice(0, 10)) {
              graphLines.push(`#   ${dep}`);
            }
          }
          if (graphLines.length > 0) {
            preamble += graphLines.join("\n") + "\n\n";
            writeGraphLog("info", "Graph context injected on read", { file: filePath, lines: graphLines.length });
            recordInjection(config, "graph-context", `imports/symbols/deps preamble on ${filePath}`);
          }
        }
      }

      if (autoSkeletonMinLines > 0) {
        const lineCount = raw.split("\n").length;
        if (lineCount >= autoSkeletonMinLines) {
          try {
            const skeleton = extractSkeleton(filePath, raw);
            if (skeleton) {
              preamble += skeleton + "\n\n";
              writeGraphLog("info", "Auto-skeleton injected on read", { file: filePath, lines: lineCount });
              recordInjection(config, "graph-context", `auto-skeleton on ${filePath} (${lineCount} lines)`);
            }
          } catch {
            writeGraphLog("warn", "Auto-skeleton failed", { file: filePath });
          }
        }
      }

      if (preamble) {
        const marker = injectionMarker(config, "graph-context", `preamble on ${filePath}`);
        out.output = (marker ? marker + "\n\n" : "") + preamble + raw;
      }
    },
  };
}
