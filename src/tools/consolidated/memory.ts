import { tool } from "../../tools/define-tool";
import type { MemoryStore } from "../../storage/sqlite";
import { MemoryGet, MemorySet, MemoryDelete, MemoryList, MemoryFetch, MemoryReplace } from "../core";
import { MemorySearch, MemoryDrilldown, MemoryDrilldownQuery } from "../search";
import type { RankWeights } from "../../application/ranking/weights";
import type { ToolDefinition } from "../define-tool";
import { TOOL_INSTRUCTIONS } from "../tool-instructions";

const SUGGESTIONS: Record<string, string> = {
  search: "\n\n---\nNEXT: `memory(mode=get, id=<node>)` for full context, or `memory(mode=drilldown, id=<node>)` for source chain.",
  get: "\n\n---\nNEXT: `memory(mode=set)` to store new info, or `learn(mode=verify, id=<node>)` to certify correctness.",
  set: "\n\n---\nNEXT: `learn(mode=verify, label=<label>)` to certify correctness.",
  delete: "\n\n---\nNEXT: `memory(mode=list)` to verify the node is removed.",
  list: "\n\n---\nNEXT: `memory(mode=get, id=<node>)` for full context of a listed node.",
  drilldown: "\n\n---\nNEXT: `memory(mode=set)` to store new info, or `memory(mode=search)` for more context.",
  drilldown_query: "\n\n---\nNEXT: `memory(mode=drilldown, id=<node>)` for source chain from a result.",
  fetch: "\n\n---\nNEXT: `memory(mode=get, id=<node>)` for full context, or `memory(mode=search)` for more.",
  replace: "\n\n---\nNEXT: `learn(mode=verify, label=<label>)` to certify the updated content.",
};

export function createMemoryTool(
  store: MemoryStore,
  defaultRerankMode?: "keyword" | "cross-encoder",
  featureWeights?: Partial<RankWeights> | undefined,
  rrfK?: number | undefined,
) {
  const handlers: Record<string, ToolDefinition> = {
    search: MemorySearch(store, defaultRerankMode, featureWeights, rrfK),
    get: MemoryGet(store),
    set: MemorySet(store),
    delete: MemoryDelete(store),
    list: MemoryList(store),
    drilldown: MemoryDrilldown(store),
    drilldown_query: MemoryDrilldownQuery(store),
    fetch: MemoryFetch(store),
    replace: MemoryReplace(store),
  };

  const t = tool({
    description: TOOL_INSTRUCTIONS.memory.description,
    args: {
      mode: tool.schema.enum(["search", "get", "set", "delete", "list", "drilldown", "drilldown_query", "fetch", "replace"]).describe(TOOL_INSTRUCTIONS.memory.args.mode),

      scope: tool.schema.enum(["global", "project", "all"]).optional().describe(TOOL_INSTRUCTIONS.memory.args.scope),
      id: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.id),
      label: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.label),
      slice: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.slice),
      query: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.query),
      content: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.content),
      summary: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.summary),
      keywords: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.keywords),
      level: tool.schema.number().int().nonnegative().optional().describe(TOOL_INSTRUCTIONS.memory.args.level),
      parent_ids: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.parent_ids),
      importance: tool.schema.number().optional().describe(TOOL_INSTRUCTIONS.memory.args.importance),
      type: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.type),
      ttl_days: tool.schema.number().int().min(0).optional().describe(TOOL_INSTRUCTIONS.memory.args.ttl_days),
      no_embedding: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.memory.args.no_embedding),
      sticky: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.memory.args.sticky),
      usefulness_score: tool.schema.number().min(0).max(5).optional().describe(TOOL_INSTRUCTIONS.memory.args.usefulness_score),
      metadata: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.metadata),

      limit: tool.schema.number().int().positive().optional().describe(TOOL_INSTRUCTIONS.memory.args.limit),
      min_level: tool.schema.number().int().nonnegative().optional().describe(TOOL_INSTRUCTIONS.memory.args.min_level),
      max_level: tool.schema.number().int().nonnegative().optional().describe(TOOL_INSTRUCTIONS.memory.args.max_level),
      min_usefulness: tool.schema.number().min(0).max(5).optional().describe(TOOL_INSTRUCTIONS.memory.args.min_usefulness),
      temporal_hops: tool.schema.number().int().min(0).max(5).optional().describe(TOOL_INSTRUCTIONS.memory.args.temporal_hops),
      rerank: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.memory.args.rerank),
      rerank_mode: tool.schema.enum(["keyword", "cross-encoder"]).optional().describe(TOOL_INSTRUCTIONS.memory.args.rerank_mode),
      tagsFilter: tool.schema.array(tool.schema.string()).optional().describe(TOOL_INSTRUCTIONS.memory.args.tagsFilter),
      subtask: tool.schema.enum(["analysis", "localization", "editing", "validation"]).optional().describe(TOOL_INSTRUCTIONS.memory.args.subtask),
      task_intent: tool.schema.enum(["debug", "implement", "understand", "plan", "verify", "research", "decide", "reflect"]).optional().describe(TOOL_INSTRUCTIONS.memory.args.task_intent),
      domain_filter: tool.schema.enum(["architecture", "operations", "knowledge", "rules", "history", "patterns", "preferences"]).optional().describe(TOOL_INSTRUCTIONS.memory.args.domain_filter),
      expand_links: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.memory.args.expand_links),
      expand_temporal: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.memory.args.expand_temporal),
      category_filter: tool.schema.enum(["episodic", "semantic"]).optional().describe(TOOL_INSTRUCTIONS.memory.args.category_filter),
      type_filter: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.type_filter),
      project_name: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.project_name),

      max_depth: tool.schema.number().int().nonnegative().optional().describe(TOOL_INSTRUCTIONS.memory.args.max_depth),
      max_results: tool.schema.number().int().positive().optional().describe(TOOL_INSTRUCTIONS.memory.args.max_results),
      oldText: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.oldText),
      newText: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.memory.args.newText),
    },
    async execute(args, ctx) {
      const mode = args.mode as string;
      const handler = handlers[mode as keyof typeof handlers];
      if (!handler) {
        return `Unknown mode: ${mode}. Available modes: ${Object.keys(handlers).join(", ")}`;
      }
      const result = await handler.execute(args, ctx);
      const suggestion = SUGGESTIONS[mode];
      if (suggestion && typeof result === "string") {
        return result + suggestion;
      }
      return result;
    },
  });

  return t;
}
