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
import type { SessionApi } from "../../plugin/session-api";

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
    description: `END OF SESSION: run reflect → distill to extract rules from mistakes. WEEKLY: run dashboard for health check.

MODES:
  reflect           — Analyze a session to create lesson nodes from failures. RUN WHEN SESSION ENDS
  distill           — Extract actionable rules from lesson nodes. ALWAYS RUN AFTER REFLECT
  verify            — Certify that a memory node's information is correct (boosts confidence). Args: id OR label (node_id is NOT accepted)
  rate              — Rate a node's usefulness (helps retrieval quality). Args: id OR label + helpful=true|false
  stats             — Fractal memory statistics (nodes per level, compression ratios)
  dashboard         — Visual overview: top nodes, type distribution, compression health
  temporal_edges    — Explore conversation flow (NEXT/DURING_SESSION edges)
  extract_patterns  — Find cross-node patterns, create summary nodes
  injection_stats   — Injection efficiency metrics
  injection_feedback — Rate injected memories for quality

WORKFLOW:
  reflect → distill (improve rules) | verify → rate (improve quality) | stats → dashboard (health check)

TIP: learn(mode="reflect") + learn(mode="distill") at END OF SESSION — never skip.
TIP: learn(mode="verify") after storing anything important — builds confidence over time.
TIP: learn(mode="dashboard") WEEKLY — catch problems before they compound.`,
    args: {
      mode: tool.schema.enum(["reflect", "distill", "verify", "rate", "stats", "dashboard", "temporal_edges", "extract_patterns", "injection_stats", "injection_feedback"]).describe("Which learning/quality operation to perform"),

      scope: tool.schema.enum(["all", "global", "project"]).optional().describe("Scope for verify/rate (default project) — separate from the label"),
      id: tool.schema.string().optional().describe("Node UUID — for verify/rate the node is identified by id OR label (node_id is NOT accepted)"),
      label: tool.schema.string().optional().describe("Exact label as stored (e.g. rule:mandatory:memory) — do NOT prepend project:/global:"),
      project_name: tool.schema.string().optional(),

      reflect: tool.schema.boolean().optional(),
      session_id: tool.schema.string().optional(),
      dry_run: tool.schema.boolean().optional(),
      use_llm: tool.schema.boolean().optional(),

      helpful: tool.schema.boolean().optional(),
      usefulness_score: tool.schema.number().min(0).max(5).optional(),

      limit: tool.schema.number().min(1).max(100).optional(),
      show_tree_depth: tool.schema.boolean().optional(),
      show_embedding_coverage: tool.schema.boolean().optional(),

      node_id: tool.schema.string().optional(),
      direction: tool.schema.enum(["outgoing", "incoming", "both"]).optional(),
      edge_type: tool.schema.string().optional(),

      upvotes: tool.schema.number().min(0).optional(),
      downvotes: tool.schema.number().min(0).optional(),
      task_outcome: tool.schema.enum(["success", "partial", "failed"]).optional(),
      needed_nodes: tool.schema.array(tool.schema.string()).optional(),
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
