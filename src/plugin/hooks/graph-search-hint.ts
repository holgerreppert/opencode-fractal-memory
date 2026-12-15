import { ensureBackgroundGraph, getActiveGraph } from "../../application/graph/build";
import { ensureGraphFresh } from "../../application/graph/freshness";
import { isCommandTool } from "./command-tool";
import { searchNodes } from "../../application/graph/query";
import type { MemConfig } from "../../infrastructure/config/config";
import { recordInjection } from "../../application/injection-visibility";
import { writeGraphLog } from "../../logging";
import type { PluginHooks, ToolAfterEvent } from "./types";

const SEARCH_TOOLS = new Set(["grep", "glob", "search"]);

function hasGraph(graph: ReturnType<typeof getActiveGraph>): graph is NonNullable<ReturnType<typeof getActiveGraph>> {
  return graph !== null && graph.nodeCount() >= 10;
}

function extractBashQuery(command: string): string | null {
  const trimmed = command.trim();
  const grepMatch = /^(?:grep|rg|ripgrep|ag)\b.*?(-[^-]+\s+)?['"]?([a-zA-Z_]\w+)['"]?/.exec(trimmed);
  if (grepMatch) return grepMatch[2]!;
  return null;
}

export function createGraphSearchHintHandler(config: MemConfig, directory: string): PluginHooks {
  const graphConfig = config.graph;
  if (!graphConfig?.enabled) return {};

  const root = directory;
  const maxFiles = graphConfig.maxFiles ?? 5000;

  return {
    "tool.execute.after": async (event: ToolAfterEvent) => {
      const input = event as unknown as { tool?: string; args?: Record<string, unknown> };
      const tool = input.tool;
      if (!tool) return;

      let query = "";

      if (SEARCH_TOOLS.has(tool)) {
        query = (input.args?.query ?? input.args?.pattern ?? input.args?.text ?? "") as string;
      } else if (isCommandTool(tool)) {
        // opencode 2.x renamed the bash tool to "shell" — match both or hints
        // silently stop firing for command-line searches (regression Oct 2026).
        const command = (input.args?.command ?? "") as string;
        const extracted = extractBashQuery(command);
        if (extracted) query = extracted;
      }

      if (!query || query.length < 2) return;

      // Freshness gate: hints must reflect the current tree, not the last build.
      await ensureGraphFresh(root, maxFiles);

      const graph = getActiveGraph();
      if (!hasGraph(graph)) {
        ensureBackgroundGraph(root, maxFiles);
        return;
      }

      const matches = searchNodes(graph, query).filter(n => n.type === "symbol");
      if (matches.length === 0) return;

      const suggestions = matches.slice(0, 3).map(m => {
        const loc = m.file ? ` in ${m.file.split("/").pop()}:${m.line}` : "";
        return `${m.label} (${m.kind ?? m.type})${loc}`;
      });

      const hint = `\n\n# Also in code graph: ${suggestions.join(", ")} — trace usage with graph(relation="callers", name="${suggestions[0]?.split(" ")[0] ?? "symbol"}") or see structure with skeletonize(path)`;

      writeGraphLog("info", "Search hint injected", { tool: input.tool, query, matches: matches.length });
      recordInjection(config, "graph-search-hint", `${suggestions.length} symbol(s) for "${query}" (${input.tool})`);

      const out = event as unknown as { output?: string };
      if (typeof out.output === "string" && !out.output.includes("code graph")) {
        out.output += hint;
      }
    },
  };
}
