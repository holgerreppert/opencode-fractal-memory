import { tool } from "../tools/define-tool";
import { getActiveGraph, ensureBackgroundGraph, buildGraph } from "../application/graph/build";
import { ensureGraphFresh } from "../application/graph/freshness";
import type { CodeGraph } from "../application/graph/graph";
import { callers, callees, callChain, searchNodes, explain, shortestPath, getFileContext } from "../application/graph/query";
import { trackGraphTool } from "../application/graph/usage";
import { memLog } from "../logging";
import { wrapWithTracking } from "./shared";
import { TOOL_INSTRUCTIONS } from "./tool-instructions";

export type GraphRelation = "callers" | "callees" | "call_chain" | "imports" | "dependents" | "search" | "explain" | "path";

export interface GraphToolParams {
  relation: GraphRelation;
  name?: string;
  file?: string;
  depth?: number;
  query?: string;
  from?: string;
  to?: string;
  id?: string;
  limit?: number;
}

export interface GraphToolResult {
  relation: GraphRelation;
  results: unknown;
  truncated: boolean;
  error?: string;
}

function hasGraph(graph: CodeGraph | null): graph is CodeGraph {
  return graph !== null && graph.nodeCount() >= 10;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatSymbols(items: any[]): unknown[] {
  return items.map((i: { name: string; file: string; line?: number; kind?: string }) => ({
    name: i.name,
    kind: i.kind ?? "unknown",
    file: i.file,
    line: i.line ?? 0,
  }));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatCallResults(results: any[]): unknown[] {
  return results.map((r: { caller: { name: string; file: string; line?: number; kind?: string }; callee: { name: string; file: string; line?: number; kind?: string } }) => ({
    caller: {
      name: r.caller.name,
      kind: r.caller.kind ?? "unknown",
      file: r.caller.file,
      line: r.caller.line ?? 0,
    },
    callee: {
      name: r.callee.name,
      kind: r.callee.kind ?? "unknown",
      file: r.callee.file,
      line: r.callee.line ?? 0,
    },
  }));
}

export function executeGraphTool(params: GraphToolParams, root?: string): GraphToolResult {
  const projectRoot = root ?? process.cwd();
  let graph = getActiveGraph();

  if (!hasGraph(graph)) {
    ensureBackgroundGraph(projectRoot);
    graph = getActiveGraph();
  }
  if (!hasGraph(graph)) {
    try {
      const result = buildGraph(projectRoot, 5000);
      graph = result.graph;
    } catch {
      return { relation: params.relation, results: [], truncated: false, error: "Graph build failed. Check logs for details." };
    }
  }

  trackGraphTool(params.relation, "graph-tool");

  try {
    switch (params.relation) {
      case "callers": {
        if (!params.name) return { relation: "callers", results: [], truncated: false, error: "name is required for callers" };
        const result = callers(graph, params.name);
        return { relation: "callers", results: formatCallResults(result.slice(0, params.limit ?? 200)), truncated: result.length > (params.limit ?? 200) };
      }
      case "callees": {
        if (!params.name) return { relation: "callees", results: [], truncated: false, error: "name is required for callees" };
        const result = callees(graph, params.name);
        return { relation: "callees", results: formatCallResults(result.slice(0, params.limit ?? 200)), truncated: result.length > (params.limit ?? 200) };
      }
      case "call_chain": {
        if (!params.name) return { relation: "call_chain", results: [], truncated: false, error: "name is required for call_chain" };
        const depth = params.depth ?? 5;
        const result = callChain(graph, params.name, depth);
        return {
          relation: "call_chain",
          results: {
            symbol: { name: result.symbol.name, kind: result.symbol.kind ?? "unknown", file: result.symbol.file, line: result.symbol.line ?? 0 },
            chain: result.chain.map(e => ({
              depth: e.depth,
              callers: formatSymbols(e.callers),
            })),
          },
          truncated: result.truncated,
        };
      }
      case "imports": {
        if (!params.file) return { relation: "imports", results: [], truncated: false, error: "file is required for imports" };
        const context = getFileContext(graph, params.file, projectRoot);
        if (!context) return { relation: "imports", results: [], truncated: false, error: `File not found in graph: ${params.file}` };
        return { relation: "imports", results: context.imports, truncated: false };
      }
      case "dependents": {
        if (!params.file) return { relation: "dependents", results: [], truncated: false, error: "file is required for dependents" };
        const context = getFileContext(graph, params.file, projectRoot);
        if (!context) return { relation: "dependents", results: [], truncated: false, error: `File not found in graph: ${params.file}` };
        return { relation: "dependents", results: context.dependents, truncated: false };
      }
      case "search": {
        if (!params.query) return { relation: "search", results: [], truncated: false, error: "query is required for search" };
        const result = searchNodes(graph, params.query);
        const limit = params.limit ?? 50;
        return {
          relation: "search",
          results: result.slice(0, limit).map(n => ({
            id: n.id,
            name: n.label,
            kind: n.kind ?? n.type,
            file: n.file ?? "",
            line: n.line ?? 0,
          })),
          truncated: result.length > limit,
        };
      }
      case "explain": {
        if (!params.id) return { relation: "explain", results: [], truncated: false, error: "id is required for explain" };
        const result = explain(graph, params.id);
        if (!result) return { relation: "explain", results: [], truncated: false, error: `Node not found: ${params.id}` };
        return {
          relation: "explain",
          results: {
            node: { name: result.node.label, kind: result.node.kind ?? result.node.type, file: result.node.file ?? "", line: result.node.line ?? 0 },
            degree: result.degree,
            community: result.community,
            neighbors: result.neighbors.map(n => ({
              name: n.label,
              relation: n.relation,
              file: n.file ?? "",
              line: n.line ?? 0,
            })),
          },
          truncated: false,
        };
      }
      case "path": {
        if (!params.from || !params.to) return { relation: "path", results: [], truncated: false, error: "from and to are required for path" };
        const result = shortestPath(graph, params.from, params.to);
        if (!result) return { relation: "path", results: [], truncated: false, error: "No path found" };
        return {
          relation: "path",
          results: {
            path: result.path.map(p => ({ name: p.label, file: p.file ?? "", line: p.line ?? 0 })),
            length: result.length,
          },
          truncated: false,
        };
      }
      default:
        // Empty input ({}) used to fall through the switch and return
        // `undefined`, which crashed downstream formatting
        // ("undefined is not an object"). Return a real error instead.
        return {
          relation: (params.relation ?? "unknown") as GraphRelation,
          results: [],
          truncated: false,
          error: `relation is required. One of: callers, callees, call_chain, imports, dependents, search, explain, path (got ${String(params.relation)})`,
        };
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    memLog("error", "graph-tool", `Execution failed`, { relation: params.relation, error: msg });
    return { relation: params.relation, results: [], truncated: false, error: msg };
  }
}

export function createGraphPluginTool(root?: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const t: any = tool({
    description: TOOL_INSTRUCTIONS.graph.description,
    args: {
      relation: tool.schema
        .enum([
          "callers",
          "callees",
          "call_chain",
          "imports",
          "dependents",
          "search",
          "explain",
          "path",
        ])
        .describe(TOOL_INSTRUCTIONS.graph.args.relation),
      name: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.graph.args.name),
      file: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.graph.args.file),
      depth: tool.schema.number().int().optional().describe(TOOL_INSTRUCTIONS.graph.args.depth),
      query: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.graph.args.query),
      from: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.graph.args.from),
      to: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.graph.args.to),
      id: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.graph.args.id),
      limit: tool.schema.number().int().optional().describe(TOOL_INSTRUCTIONS.graph.args.limit),
    },
    async execute(args: Record<string, unknown>) {
      // Freshness gate: hash-diff catch-up before querying (no-op when clean),
      // so shell/external mutations can't serve stale relations.
      await ensureGraphFresh(root);
      const result = executeGraphTool(args as unknown as GraphToolParams, root);
      return { output: JSON.stringify(result, null, 2) };
    },
  });
  return wrapWithTracking(t, null, "graph");
}
