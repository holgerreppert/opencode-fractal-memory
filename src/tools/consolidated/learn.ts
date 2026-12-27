import { tool } from "../../tools/define-tool";
import type { MemoryStore } from "../../storage/sqlite";
import { MemoryVerify } from "../compress";
import { MemoryRate } from "../core";
import { MemoryStats, MemoryInjectionStats, MemoryInjectionFeedback } from "../stats";
import { MemoryReflect, MemoryDistill } from "../reflect";
import { MemoryExtractPatterns } from "../compress";
import { MemoryDashboard } from "../dashboard";
import { MemoryTemporalEdges } from "../temporal";
import type { ToolDefinition } from "../define-tool";
import type { SessionApi } from "../../domain/ports/SessionApi";
import { TOOL_INSTRUCTIONS } from "../tool-instructions";

const SUGGESTIONS: Record<string, string> = {
  reflect: "\n\n---\nNEXT: `learn(mode=distill)` to extract actionable rules from lessons, or `learn(mode=dashboard)` for health.",
  distill: "\n\n---\nNEXT: `context(mode=check)` to verify changes, or `learn(mode=dashboard)` to see updated rules.",
  verify: "\n\n---\nNEXT: `message` to continue work, or `learn(mode=rate)` to adjust usefulness.",
  rate: "\n\n---\nNEXT: `learn(mode=verify)` to certify correctness, or `learn(mode=stats)` for overview.",
  stats: "\n\n---\nNEXT: `learn(mode=dashboard)` for visual overview, or `context(mode=check)` for pressure.",
  dashboard: "\n\n---\nNEXT: `learn(mode=stats)` for details, or `context(mode=check)` for context pressure.",
  temporal_edges: "\n\n---\nNEXT: `memory(mode=search)` for more context, or `learn(mode=stats)` for overview.",
  extract_patterns: "\n\n---\nNEXT: `context(mode=compress)` to promote patterns to higher levels.",
  injection_stats: "\n\n---\nNEXT: `learn(mode=injection_feedback)` to rate injection quality.",
  injection_feedback: "\n\n---\nNEXT: `context(mode=inject)` for automatic injection, or `memory(mode=search)` to find nodes.",
};

export function createLearnTool(store: MemoryStore, client?: SessionApi | undefined) {
  const handlers: Record<string, ToolDefinition> = {
    reflect: MemoryReflect(store, client),
    distill: MemoryDistill(store, client),
    verify: MemoryVerify(store),
    rate: MemoryRate(store),
    stats: MemoryStats(store),
    dashboard: MemoryDashboard(store),
    temporal_edges: MemoryTemporalEdges(store),
    extract_patterns: MemoryExtractPatterns(store),
    injection_stats: MemoryInjectionStats(store),
    injection_feedback: MemoryInjectionFeedback(store),
  };

  const t = tool({
    description: TOOL_INSTRUCTIONS.learn.description,
    args: {
      mode: tool.schema.enum(["reflect", "distill", "verify", "rate", "stats", "dashboard", "temporal_edges", "extract_patterns", "injection_stats", "injection_feedback"]).describe(TOOL_INSTRUCTIONS.learn.args.mode),

      scope: tool.schema.enum(["all", "global", "project"]).optional().describe(TOOL_INSTRUCTIONS.learn.args.scope),
      id: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.learn.args.id),
      label: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.learn.args.label),
      project_name: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.learn.args.project_name),

      reflect: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.learn.args.reflect),
      session_id: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.learn.args.session_id),
      dry_run: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.learn.args.dry_run),
      use_llm: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.learn.args.use_llm),

      helpful: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.learn.args.helpful),
      usefulness_score: tool.schema.number().min(0).max(5).optional().describe(TOOL_INSTRUCTIONS.learn.args.usefulness_score),

      limit: tool.schema.number().min(1).max(100).optional().describe(TOOL_INSTRUCTIONS.learn.args.limit),
      show_tree_depth: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.learn.args.show_tree_depth),
      show_embedding_coverage: tool.schema.boolean().optional().describe(TOOL_INSTRUCTIONS.learn.args.show_embedding_coverage),

      node_id: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.learn.args.node_id),
      direction: tool.schema.enum(["outgoing", "incoming", "both"]).optional().describe(TOOL_INSTRUCTIONS.learn.args.direction),
      edge_type: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.learn.args.edge_type),

      upvotes: tool.schema.number().min(0).optional().describe(TOOL_INSTRUCTIONS.learn.args.upvotes),
      downvotes: tool.schema.number().min(0).optional().describe(TOOL_INSTRUCTIONS.learn.args.downvotes),
      task_outcome: tool.schema.enum(["success", "partial", "failed"]).optional().describe(TOOL_INSTRUCTIONS.learn.args.task_outcome),
      needed_nodes: tool.schema.array(tool.schema.string()).optional().describe(TOOL_INSTRUCTIONS.learn.args.needed_nodes),
    },
    async execute(args, ctx) {
      const mode = args.mode as string;
      const handler = handlers[mode];
      if (!handler) {
        return `Unknown mode: ${mode}. Available modes: ${Object.keys(handlers).join(", ")}`;
      }
      // Forgiving: verify/rate identify the node by id OR label, but agents
      // keep passing node_id (from other tools' arg names) or nothing at all.
      // Map node_id → id so the call still resolves.
      const effectiveArgs =
        (mode === "verify" || mode === "rate") && !args.id && !args.label && args.node_id
          ? { ...args, id: args.node_id }
          : args;
      const result = await handler.execute(effectiveArgs, ctx);
      const suggestion = SUGGESTIONS[mode];
      if (suggestion && typeof result === "string") {
        return result + suggestion;
      }
      return result;
    },
  });

  return t;
}
