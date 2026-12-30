import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createApplication } from "../infrastructure/composition-root";
import type { MemoryStore } from "../storage/sqlite";
import type { MemoryNodeType } from "../storage/sqlite";
import { withMcpLogging, mcpLog } from "./logging";
import { nodeToPlain, ensureScope, resourceStats } from "./transform";
import { VERSION } from "../version";
import { executeGraphTool } from "../tools/graph";
import { TOOL_INSTRUCTIONS } from "../tools/tool-instructions";

let store: MemoryStore;

async function handleSearch(args: Record<string, unknown>) {
  const q = (args.query as string)?.trim();
  if (!q) return { content: [{ type: "text" as const, text: "[]" }] };

  const scope = (args.scope as "global" | "project") ?? "project";
  const limit = (args.limit as number) ?? 50;
  const projectName = args.project_name as string | undefined;
  try {
    const mode = (args.search_mode as "hybrid" | "bm25" | "text") ?? "hybrid";
    const { generateEmbedding } = await import("../infrastructure/llm/embeddings");
    const { searchNodes } = await import("../application/search");
    const opts: { limit: number; mode: "hybrid" | "bm25" | "text"; scope: "global" | "project"; projectName?: string | undefined } = {
      limit,
      mode,
      scope,
    };
    if (projectName !== undefined) opts.projectName = projectName;
    const nodes = await searchNodes(store, generateEmbedding, q, opts);
    return { content: [{ type: "text" as const, text: JSON.stringify(nodes.map(r => nodeToPlain(r.node)), null, 2) }] };
  } catch (e) {
    return {
      content: [{ type: "text" as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }],
      isError: true,
    };
  }
}

export async function createMemoryMcpServer(projectDir: string, globalDbPath: string): Promise<McpServer> {
  mcpLog("info", "Creating memory store", { projectDir });
  const ctx = await createApplication(projectDir, globalDbPath);
  store = ctx.store;
  mcpLog("info", "Memory store created");

  const server = new McpServer(
    { name: "opencode-fractal-memory", version: VERSION },
    { capabilities: { tools: {}, resources: {} } }
  );

  server.registerTool(
    "memory",
    {
      description: TOOL_INSTRUCTIONS.mcp_memory.description,
      inputSchema: {
        mode: z.enum(["search", "get", "fetch", "list", "stats", "set", "delete"]).describe(TOOL_INSTRUCTIONS.mcp_memory.args.mode),

        // shared params
        scope: z.enum(["global", "project"]).optional().default("project"),
        project_name: z.string().optional(),

        // search params
        query: z.string().optional().describe(TOOL_INSTRUCTIONS.mcp_memory.args.query),
        search_mode: z.enum(["hybrid", "bm25", "text"]).optional().default("hybrid").describe(TOOL_INSTRUCTIONS.mcp_memory.args.search_mode),

        // get/fetch params
        id: z.string().optional().describe(TOOL_INSTRUCTIONS.mcp_memory.args.id),
        label: z.string().optional().describe(TOOL_INSTRUCTIONS.mcp_memory.args.label),

        // list params
        level: z.number().int().min(0).max(4).optional().describe(TOOL_INSTRUCTIONS.mcp_memory.args.level),
        type: z.string().optional().describe(TOOL_INSTRUCTIONS.mcp_memory.args.type),
        limit: z.number().int().positive().optional().default(100).describe(TOOL_INSTRUCTIONS.mcp_memory.args.limit),
        offset: z.number().int().nonnegative().optional().default(0).describe(TOOL_INSTRUCTIONS.mcp_memory.args.offset),

        // set params
        content: z.string().optional().describe(TOOL_INSTRUCTIONS.mcp_memory.args.content),
        importance: z.number().min(0).max(1).optional().default(0.5).describe(TOOL_INSTRUCTIONS.mcp_memory.args.importance),
        metadata: z.string().optional().describe(TOOL_INSTRUCTIONS.mcp_memory.args.metadata),
      },
    },
    withMcpLogging("memory", async (args) => {
      const mode = args.mode;
      try {
        switch (mode) {
          case "search":
            return await handleSearch(args as Record<string, unknown>);
          case "get": {
            const node = await store.getNode(args.id!);
            return { content: [{ type: "text" as const, text: JSON.stringify(nodeToPlain(node), null, 2) }] };
          }
          case "fetch": {
            const node = await store.getNodeByLabel(ensureScope(args.scope), args.label!);
            return { content: [{ type: "text" as const, text: JSON.stringify(nodeToPlain(node), null, 2) }] };
          }
          case "list": {
            let nodes = await store.listNodes(args.scope, args.level as 0 | 1 | 2 | 3 | 4 | undefined, undefined, undefined, undefined, args.project_name);
            if (args.type) nodes = nodes.filter(n => n.type === args.type);
            const total = nodes.length;
            if (args.offset! > 0) nodes = nodes.slice(args.offset);
            if (args.limit) nodes = nodes.slice(0, args.limit);
            return {
              content: [{ type: "text" as const, text: JSON.stringify({ total, nodes: nodes.map(n => nodeToPlain(n)) }, null, 2) }],
            };
          }
          case "stats": {
            const [stats, nodes] = await Promise.all([
              store.getFractalStats(args.scope, args.project_name),
              store.listNodes(args.scope, undefined, undefined, undefined, undefined, args.project_name),
            ]);
            const total = stats.totalNodes;
            const avgImportance = total > 0 ? nodes.reduce((s, n) => s + n.importance, 0) / total : 0;
            const avgUsefulness = total > 0 ? nodes.reduce((s, n) => s + (n.usefulnessScore ?? 0), 0) / total : 0;
            const stickyCount = nodes.filter(n => n.sticky).length;
            const types: Record<string, number> = {};
            for (const n of nodes) {
              const t = n.type ?? "unknown";
              types[t] = (types[t] ?? 0) + 1;
            }
            return {
              content: [{
                type: "text" as const,
                text: JSON.stringify({
                  scope: args.scope,
                  totalNodes: total,
                  nodesPerLevel: stats.nodesPerLevel,
                  nodesPerType: types,
                  avgImportance: Math.round(avgImportance * 100) / 100,
                  avgUsefulness: Math.round(avgUsefulness * 100) / 100,
                  totalAccessCount: nodes.reduce((s, n) => s + n.accessCount, 0),
                  stickyCount,
                }, null, 2),
              }],
            };
          }
          case "set": {
            const scope = ensureScope(args.scope);
            let metadata: Record<string, unknown> | null = null;
            if (args.metadata) {
              try {
                metadata = JSON.parse(args.metadata);
              } catch {
                return {
                  content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: "metadata must be valid JSON" }) }],
                  isError: true,
                };
              }
            }
            const existing = await store.getNodeByLabel(scope, args.label!).catch(() => null);
            if (existing) {
              await store.updateNode(existing.id, {
                content: args.content ?? existing.content,
                level: (args.level as 0 | 1 | 2 | 3 | 4 | 5) ?? existing.level,
                type: (args.type as MemoryNodeType | null) ?? existing.type,
                importance: args.importance ?? existing.importance,
                metadata: metadata ?? existing.metadata,
              });
              return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, id: existing.id, action: "updated" }) }] };
            }
            const created = await store.createNode({
              scope,
              label: args.label!,
              content: args.content ?? "",
              level: (args.level as 0 | 1 | 2 | 3 | 4 | 5) ?? 0,
              type: (args.type as import("../storage/types").MemoryNodeType | null) ?? null,
              importance: args.importance ?? 0.5,
              metadata,
              projectName: args.project_name ?? store.projectName,
              source: "manual",
            });
            return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, id: created.id, action: "created" }) }] };
          }
          case "delete": {
            const node = await store.getNode(args.id!).catch(() => null);
            if (!node) {
              return { content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: "Node not found" }) }], isError: true };
            }
            await store.deleteNode(args.id!);
            return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, id: args.id, action: "deleted" }) }] };
          }
          default:
            return { content: [{ type: "text" as const, text: `Unknown mode: ${mode}` }], isError: true };
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("not found")) {
          return { content: [{ type: "text" as const, text: "Node not found" }], isError: true };
        }
        return { content: [{ type: "text" as const, text: `Error: ${msg}` }], isError: true };
      }
    })
  );

  // ==================== Expand Tool (stashed output) ====================
  const { createExpandTool } = await import("../tools/expand");
  const expandTool = createExpandTool();
  server.registerTool(
    "expand",
    {
      description: (expandTool as { description?: string }).description ?? "Retrieve stashed tool output",
      inputSchema: ((expandTool as { args?: Record<string, unknown> }).args ?? {}) as Record<string, z.ZodTypeAny>,
    },
    withMcpLogging("expand", async (args) => {
      const exec = (expandTool as unknown as { execute?: (a: unknown, ctx: unknown) => Promise<unknown> }).execute;
      if (!exec) return { content: [{ type: "text" as const, text: "expand tool not available" }], isError: true } as const;
      const res = await exec(args, {} as unknown);
      return { content: [{ type: "text" as const, text: String(res) }] };
    }),
  );

  // ==================== Graph Tool ====================

  server.registerTool(
    "graph",
    {
      description: TOOL_INSTRUCTIONS.mcp_graph.description,
      inputSchema: {
        relation: z.enum(["callers", "callees", "call_chain", "imports", "dependents", "search", "explain", "path"]).describe(TOOL_INSTRUCTIONS.mcp_graph.args.relation),
        name: z.string().optional().describe(TOOL_INSTRUCTIONS.mcp_graph.args.name),
        file: z.string().optional().describe(TOOL_INSTRUCTIONS.mcp_graph.args.file),
        depth: z.number().int().min(1).max(10).optional().describe(TOOL_INSTRUCTIONS.mcp_graph.args.depth),
        query: z.string().optional().describe(TOOL_INSTRUCTIONS.mcp_graph.args.query),
        from: z.string().optional().describe(TOOL_INSTRUCTIONS.mcp_graph.args.from),
        to: z.string().optional().describe(TOOL_INSTRUCTIONS.mcp_graph.args.to),
        id: z.string().optional().describe(TOOL_INSTRUCTIONS.mcp_graph.args.id),
        limit: z.number().int().positive().optional().describe(TOOL_INSTRUCTIONS.mcp_graph.args.limit),
      },
    },
    withMcpLogging("graph", async (args) => {
      const result = executeGraphTool(args as import("../tools/graph").GraphToolParams);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    })
  );

  server.registerResource(
    "Memory Stats (project)",
    "memory://stats/project",
    { description: "Memory statistics for project scope" },
    async (uri) => {
      mcpLog("info", "resource:read", { uri: uri.href });
      return { contents: [{ uri: uri.href, text: await resourceStats("project", store), mimeType: "application/json" }] };
    }
  );

  server.registerResource(
    "Memory Stats (global)",
    "memory://stats/global",
    { description: "Memory statistics for global scope" },
    async (uri) => {
      mcpLog("info", "resource:read", { uri: uri.href });
      return { contents: [{ uri: uri.href, text: await resourceStats("global", store), mimeType: "application/json" }] };
    }
  );

  return server;
}
