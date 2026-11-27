import { tool } from "../../tools/define-tool";
import type { MemoryStore } from "../../storage/sqlite";
import { MemoryCompress } from "../compress";
import { MemoryLlmCompress } from "../llm-compress";
import { MemoryCheckContext, MemoryToolStats } from "../stats";
import { MemoryTotalTokens, MemorySessionStats } from "../session";
import { MemoryInject } from "../inject";
import { MemoryMiddleTerm } from "../middle-term";
import { MemoryRecallContext } from "../recall-context";
import { MemoryCacheStatus } from "../cache-status";
import type { ToolDefinition } from "../define-tool";
import { TOOL_INSTRUCTIONS } from "../tool-instructions";

const SUGGESTIONS: Record<string, string> = {
  compress: "\n\n---\nNEXT: `context(mode=check)` to verify pressure dropped, or `context(mode=recall)` to recover state.",
  check: "\n\n---\nIf >60%: `context(mode=compress)`. If >80%: compress immediately. After: `context(mode=recall)` to recover.",
  inject: "\n\n---\nNEXT: `memory(mode=search)` to find what was injected, or `learn(mode=dashboard)` for health overview.",
  total_tokens: "\n\n---\nIf memory >60%: `context(mode=compress)`. If conversation >80%: consider summary.",
  middle_term: "\n\n---\nNEXT: `context(mode=recall)` for archived context, or `memory(mode=search)` for related nodes.",
  recall: "\n\n---\nNEXT: `memory(mode=search)` for more context, or `context(mode=middle_term)` for snapshots.",
  cache_status: "\n\n---\nNEXT: `context(mode=check)` for pressure, or `memory(mode=list)` for all nodes.",
  tool_stats: "\n\n---\nNEXT: `learn(mode=dashboard)` for system health, or `context(mode=check)` for pressure.",
  session_stats: "\n\n---\nNEXT: `context(mode=check)` for current pressure, or `learn(mode=reflect)` for lessons.",
};

export function createContextTool(store: MemoryStore, client?: unknown) {
  const handlers: Record<string, ToolDefinition> = {
    compress: MemoryCompress(store),
    check: MemoryCheckContext(store),
    total_tokens: MemoryTotalTokens(store, client),
    inject: MemoryInject(store),
    middle_term: MemoryMiddleTerm(store),
    recall: MemoryRecallContext(store),
    cache_status: MemoryCacheStatus(store),
    tool_stats: MemoryToolStats(store),
    session_stats: MemorySessionStats(store),
  };

  const llmHandler = MemoryLlmCompress(store, client);

  const t = tool({
    description: TOOL_INSTRUCTIONS.context.description,
    args: {
      mode: tool.schema.enum(["compress", "llm_compress", "check", "total_tokens", "inject", "middle_term", "recall", "cache_status", "tool_stats", "session_stats"]).describe(TOOL_INSTRUCTIONS.context.args.mode),

      scope: tool.schema.enum(["all", "global", "project"]).optional().describe(TOOL_INSTRUCTIONS.context.args.scope),
      level: tool.schema.number().int().nonnegative().optional().describe(TOOL_INSTRUCTIONS.context.args.level),
      dry_run: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.context.args.dry_run),
      force: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.context.args.force),
      project_name: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.context.args.project_name),

      threshold: tool.schema.number().min(0).max(1).optional().describe(TOOL_INSTRUCTIONS.context.args.threshold),
      node_ids: tool.schema.array(tool.schema.string()).optional().describe(TOOL_INSTRUCTIONS.context.args.node_ids),

      session_id: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.context.args.session_id),
      include_messages: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.context.args.include_messages),

      query: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.context.args.query),
      maxTokens: tool.schema.number().int().positive().optional().describe(TOOL_INSTRUCTIONS.context.args.maxTokens),
      maxNodes: tool.schema.number().int().positive().optional().describe(TOOL_INSTRUCTIONS.context.args.maxNodes),
      maxLevel: tool.schema.number().int().optional().describe(TOOL_INSTRUCTIONS.context.args.maxLevel),
      minConfidence: tool.schema.number().min(0).max(1).optional().describe(TOOL_INSTRUCTIONS.context.args.minConfidence),
      budgetMode: tool.schema.enum(["dynamic", "strict"]).optional().describe(TOOL_INSTRUCTIONS.context.args.budgetMode),
      includeConfidential: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.context.args.includeConfidential),
      costWeight: tool.schema.number().positive().optional().describe(TOOL_INSTRUCTIONS.context.args.costWeight),
      debug: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.context.args.debug),
      fallbackMessage: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.context.args.fallbackMessage),

      sessionId: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.context.args.sessionId),
      limit: tool.schema.number().int().positive().optional().describe(TOOL_INSTRUCTIONS.context.args.limit),
    },
    async execute(args, ctx) {
      const mode = args.mode as string;

      if (mode === "llm_compress") {
        const result = await llmHandler.execute(args, ctx);
        const suggestion = "\n\n---\nNEXT: `context(mode=check)` to verify compression quality, or run standard compress next.";
        if (typeof result === "string") return result + suggestion;
        return result;
      }

      const handler = handlers[mode];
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
