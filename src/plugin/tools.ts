import type { MemoryStore } from "../storage/sqlite";
import type { ToolDefinition } from "../tools/define-tool";
import type { SessionApi } from "./session-api";
import { tool } from "../tools/define-tool";
import type { MemConfig } from "../infrastructure/config/config";
import { memLog } from "../logging";
import { createMemoryTool } from "../tools/consolidated/memory";
import { createContextTool } from "../tools/consolidated/context";
import { createLearnTool } from "../tools/consolidated/learn";
import { createJournalTool } from "../tools/consolidated/journal";
import { createGraphPluginTool } from "../tools/graph";
import { createRefactorTool } from "../tools/refactor";
import { createSkeletonizeTool } from "../tools/consolidated/skeletonize";
import { createContextCompressTool } from "../tools/context-compress";
import { createSessionMessagesTool } from "../tools/session-messages";
import { createExpandTool } from "../tools/expand";
import { createProjectHubTool } from "../tools/project-hub";
import { ToastService } from "../infrastructure/toast-service";
import type { JournalStore, JournalContext } from "../application/journal";
import { TOOL_INSTRUCTIONS } from "../tools/tool-instructions";

export function createToolMap(
  store: MemoryStore,
  journalTools: Record<string, ToolDefinition>,
  session: SessionApi,
  journalStore: JournalStore | null,
  journalCtx: JournalContext,
  memConfig: MemConfig,
  toastService: ToastService,
  directory: string,
) {
  const rerankMode = memConfig.ollama?.strategy === "cross-encoder" ? "cross-encoder" : memConfig.ollama?.strategy === "llm" ? "keyword" : undefined;
  const compressTool = createContextCompressTool(store, session, memConfig, toastService);
  memLog("info", "tool-map", "CREATED archivecontext tool", {
    toolID: "archivecontext",
    hasExecute: typeof (compressTool as { execute?: unknown }).execute === "function",
    argKeys: Object.keys(((compressTool as { args?: object }).args ?? {})),
    description: ((compressTool as { description?: string }).description ?? "").slice(0, 80),
  });
  const memoryTool = createMemoryTool(store, rerankMode) as unknown as ToolDefinition & { execute: (args: Record<string, unknown>, ctx: unknown) => Promise<string> };
  // Verb-named aliases for discoverability (same handlers, clearer intent — Anthropic namespacing)
  const memorySearchAlias = tool({
    description: TOOL_INSTRUCTIONS.memory_search.description,
    args: {
      query: tool.schema.string().describe(TOOL_INSTRUCTIONS.memory_search.args.query),
      limit: tool.schema.number().int().positive().optional().describe(TOOL_INSTRUCTIONS.memory_search.args.limit),
      tagsFilter: tool.schema.array(tool.schema.string()).optional().describe(TOOL_INSTRUCTIONS.memory_search.args.tagsFilter),
      rerank: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.memory_search.args.rerank),
      rerank_mode: tool.schema.enum(["keyword", "cross-encoder"]).optional().describe(TOOL_INSTRUCTIONS.memory_search.args.rerank_mode),
      scope: tool.schema.enum(["global", "project", "all"]).optional().describe(TOOL_INSTRUCTIONS.memory_search.args.scope),
      category_filter: tool.schema.enum(["episodic", "semantic"]).optional().describe(TOOL_INSTRUCTIONS.memory_search.args.category_filter),
      min_level: tool.schema.number().int().nonnegative().optional().describe(TOOL_INSTRUCTIONS.memory_search.args.min_level),
      max_level: tool.schema.number().int().nonnegative().optional().describe(TOOL_INSTRUCTIONS.memory_search.args.max_level),
    },
    async execute(args, ctx) {
      return (memoryTool as unknown as { execute: (a: unknown, c: unknown) => Promise<string> }).execute({ ...args, mode: "search" }, ctx);
    },
  });
  const memoryFetchAlias = tool({
    description: TOOL_INSTRUCTIONS.memory_fetch.description,
    args: {
      label: tool.schema.string().describe(TOOL_INSTRUCTIONS.memory_fetch.args.label),
      scope: tool.schema.enum(["global", "project", "all"]).optional().describe(TOOL_INSTRUCTIONS.memory_fetch.args.scope),
      slice: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory_fetch.args.slice),
    },
    async execute(args, ctx) {
      return (memoryTool as unknown as { execute: (a: unknown, c: unknown) => Promise<string> }).execute({ ...args, mode: "fetch" }, ctx);
    },
  });
  const memoryGetAlias = tool({
    description: TOOL_INSTRUCTIONS.memory_get.description,
    args: {
      id: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory_get.args.id),
      label: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory_get.args.label),
      scope: tool.schema.enum(["global", "project", "all"]).optional().describe(TOOL_INSTRUCTIONS.memory_get.args.scope),
    },
    async execute(args, ctx) {
      return (memoryTool as unknown as { execute: (a: unknown, c: unknown) => Promise<string> }).execute({ ...args, mode: "get" }, ctx);
    },
  });
  const memorySetAlias = tool({
    description: TOOL_INSTRUCTIONS.memory_set.description,
    args: {
      label: tool.schema.string().describe(TOOL_INSTRUCTIONS.memory_set.args.label),
      content: tool.schema.string().describe(TOOL_INSTRUCTIONS.memory_set.args.content),
      type: tool.schema.string().describe(TOOL_INSTRUCTIONS.memory_set.args.type),
      summary: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory_set.args.summary),
      importance: tool.schema.number().optional().describe(TOOL_INSTRUCTIONS.memory_set.args.importance),
      level: tool.schema.number().int().nonnegative().optional().describe(TOOL_INSTRUCTIONS.memory_set.args.level),
      sticky: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.memory_set.args.sticky),
    },
    async execute(args, ctx) {
      return (memoryTool as unknown as { execute: (a: unknown, c: unknown) => Promise<string> }).execute({ ...args, mode: "set" }, ctx);
    },
  });

  const map = {
    archivecontext: compressTool,
    expand: createExpandTool(),
    memory: memoryTool,
    memory_search: memorySearchAlias,
    memory_fetch: memoryFetchAlias,
    memory_get: memoryGetAlias,
    memory_set: memorySetAlias,
    project_hub: createProjectHubTool(store),
    context: createContextTool(store, session),
    learn: createLearnTool(store, session),
    journal: createJournalTool(journalStore, journalCtx, store),
    graph: createGraphPluginTool(directory),
    refactor: createRefactorTool(directory),
    skeletonize: createSkeletonizeTool(),
    memory_session_messages: createSessionMessagesTool(session),
  };
  memLog("info", "tool-map", "TOOL-MAP-RETURNED", { keys: Object.keys(map) });
  return map;
}
