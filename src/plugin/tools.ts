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
import { createSkillTool } from "../tools/skill";
import { createProjectHubTool } from "../tools/project-hub";
import { ToastService } from "../infrastructure/toast-service";
import type { JournalStore, JournalContext } from "../application/journal";
import { TOOL_INSTRUCTIONS } from "../tools/tool-instructions";

export function createToolMap(
  store: MemoryStore,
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
  const memoryTool = createMemoryTool(store, rerankMode, memConfig.ranking?.featureWeights, memConfig.ranking?.rrfK) as unknown as ToolDefinition & { execute: (args: Record<string, unknown>, ctx: unknown) => Promise<string> };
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
      min_usefulness: tool.schema.number().min(0).max(5).optional().describe(TOOL_INSTRUCTIONS.memory_search.args.min_usefulness),
      project_name: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory_search.args.project_name),
      subtask: tool.schema.enum(["analysis", "localization", "editing", "validation"]).optional().describe(TOOL_INSTRUCTIONS.memory_search.args.subtask),
      task_intent: tool.schema.enum(["debug", "implement", "understand", "plan", "verify", "research", "decide", "reflect"]).optional().describe(TOOL_INSTRUCTIONS.memory_search.args.task_intent),
      domain_filter: tool.schema.enum(["architecture", "operations", "knowledge", "rules", "history", "patterns", "preferences"]).optional().describe(TOOL_INSTRUCTIONS.memory_search.args.domain_filter),
      type: tool.schema.enum(["storedcontext", "workflow"]).optional().describe(TOOL_INSTRUCTIONS.memory_search.args.type),
      type_filter: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory_search.args.type_filter),
      temporal_hops: tool.schema.number().int().min(0).max(5).optional().describe(TOOL_INSTRUCTIONS.memory_search.args.temporal_hops),
      expand_links: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.memory_search.args.expand_links),
      expand_temporal: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.memory_search.args.expand_temporal),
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
    // Schema parity with the unified memory tool's set-relevant args is
    // load-bearing: the runtime validates against THIS shape, then execute
    // spreads the args into memoryTool — anything missing here is silently
    // dropped while the set still reports success (that is exactly how
    // parent_ids/keywords were lost). Kept in sync by tools.test.ts.
    args: {
      scope: tool.schema.enum(["global", "project", "all"]).optional().describe(TOOL_INSTRUCTIONS.memory_set.args.scope),
      label: tool.schema.string().describe(TOOL_INSTRUCTIONS.memory_set.args.label),
      content: tool.schema.string().describe(TOOL_INSTRUCTIONS.memory_set.args.content),
      type: tool.schema.string().describe(TOOL_INSTRUCTIONS.memory_set.args.type),
      summary: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory_set.args.summary),
      keywords: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory_set.args.keywords),
      level: tool.schema.number().int().nonnegative().optional().describe(TOOL_INSTRUCTIONS.memory_set.args.level),
      parent_ids: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory_set.args.parent_ids),
      importance: tool.schema.number().optional().describe(TOOL_INSTRUCTIONS.memory_set.args.importance),
      ttl_days: tool.schema.number().int().min(0).optional().describe(TOOL_INSTRUCTIONS.memory_set.args.ttl_days),
      no_embedding: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.memory_set.args.no_embedding),
      sticky: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.memory_set.args.sticky),
      usefulness_score: tool.schema.number().min(0).max(5).optional().describe(TOOL_INSTRUCTIONS.memory_set.args.usefulness_score),
      metadata: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory_set.args.metadata),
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
    skill: createSkillTool(store),
    memory_session_messages: createSessionMessagesTool(session),
  };
  memLog("info", "tool-map", "TOOL-MAP-RETURNED", { keys: Object.keys(map) });
  return map;
}
