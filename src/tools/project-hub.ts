import { tool } from "../tools/define-tool";
import type { MemoryStore, MemoryNode } from "../storage/sqlite";
import { MemoryGet, MemoryFetch, MemorySet } from "./core";
import { MemoryDrilldown, MemorySearch } from "./search";
import { TOOL_INSTRUCTIONS } from "./tool-instructions";

const HUB_LABEL = "fact:opencode-fractal-memory-hub";
const HUB_TYPES = new Set(["fact", "decision", "lesson", "fix", "convention", "architecture", "knowledge", "skill", "playbook", "dot", "workflow", "concept", "research"]);
// The description historically told agents type="arch" while HUB_TYPES only
// accepted "architecture" — 8 hard failures. Accept both, normalize to the
// stored form.
const TYPE_ALIASES: Record<string, string> = { arch: "architecture" };

async function getHubId(store: MemoryStore, scope: "global" | "project" = "project"): Promise<string | null> {
  try {
    const hub = await store.getNodeByLabel(scope, HUB_LABEL);
    return hub.id;
  } catch {
    return null;
  }
}

export function createProjectHubTool(store: MemoryStore) {
  const t = tool({
    description: TOOL_INSTRUCTIONS.project_hub.description,
    args: {
      mode: tool.schema.enum(["search", "get", "fetch", "set", "network", "drilldown"]).describe(TOOL_INSTRUCTIONS.project_hub.args.mode),
      scope: tool.schema.enum(["global", "project", "all"]).optional().describe(TOOL_INSTRUCTIONS.project_hub.args.scope),
      query: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.project_hub.args.query),
      label: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.project_hub.args.label),
      id: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.project_hub.args.id),
      content: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.project_hub.args.content),
      type: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.project_hub.args.type),
      summary: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.project_hub.args.summary),
      keywords: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.project_hub.args.keywords),
      parent_ids: tool.schema.string().optional().describe(TOOL_INSTRUCTIONS.project_hub.args.parent_ids),
      importance: tool.schema.number().optional().describe(TOOL_INSTRUCTIONS.project_hub.args.importance),
      limit: tool.schema.number().int().positive().optional().describe(TOOL_INSTRUCTIONS.project_hub.args.limit),
    },
    async execute(args, context) {
      const mode = args.mode as string;
      const scope = (args.scope ?? "project") as "global" | "project" | "all";
      // search — delegate to MemorySearch but hint hub types
      if (mode === "search") {
        if (!args.query) throw new Error("query required for search");
        const search = MemorySearch(store);
        // reuse memory search but filter post-hoc to hub types / parent-linked is done via ranking boost already
        // we just call it with same query; caller can filter via type if needed
        return await search.execute({ query: args.query, limit: args.limit ?? 8, scope, rerank: true }, context);
      }
      if (mode === "get" || mode === "fetch") {
        const handler = mode === "fetch" ? MemoryFetch(store) : MemoryGet(store);
        return await handler.execute({ label: args.label, id: args.id, scope: scope === "all" ? undefined : scope }, context);
      }
      if (mode === "drilldown") {
        const handler = MemoryDrilldown(store);
        return await handler.execute({ label: args.label, id: args.id, scope: scope === "all" ? undefined : scope }, context);
      }
      if (mode === "set") {
        if (!args.label || !args.content) throw new Error("label and content required for set");
        const type = TYPE_ALIASES[args.type ?? "fact"] ?? (args.type ?? "fact");
        if (!HUB_TYPES.has(type) && type !== "dot") {
          throw new Error(`type must be one of hub types: ${[...HUB_TYPES].join(", ")} (got ${type})`);
        }
        // ensure parent_ids includes hub
        let parentIdsStr = args.parent_ids ?? "";
        const hubId = await getHubId(store, scope === "all" ? "project" : scope);
        if (hubId) {
          const ids = parentIdsStr.split(",").map((s) => s.trim()).filter(Boolean);
          if (!ids.includes(hubId) && !ids.includes(HUB_LABEL)) {
            // prefer hub label for readability, but store will resolve label→id via parentIds handling
            // we store hub label as parent hint; nodes.ts will keep it as string, hub network uses label match too
            // to ensure vector, add hub label
            ids.unshift(HUB_LABEL);
            parentIdsStr = ids.join(",");
          }
        } else if (!parentIdsStr) {
          parentIdsStr = HUB_LABEL;
        }
        const setter = MemorySet(store);
        const result = await setter.execute({
          scope,
          label: args.label,
          content: args.content,
          type,
          summary: args.summary,
          keywords: args.keywords,
          parent_ids: parentIdsStr || undefined,
          importance: args.importance,
        }, context);
        // Fine-grained positioning check — hub-only placement is discouraged
        const ids = parentIdsStr.split(",").map((s) => s.trim()).filter(Boolean);
        const onlyHub = ids.length === 1 && (ids[0] === HUB_LABEL || (ids[0] ?? "").includes("opencode-fractal-memory-hub"));
        if (onlyHub) {
          return result + `\n\n⚠ Position: placed directly under hub root. For fine-grained network, pick most specific parent via project_hub(search+network) (e.g. arch:svelte-frontend, arch:storage-and-query-layers) and relink via parent_ids — hub --parent_ids--> arch:* --parent_ids--> your node.`;
        }
        return result;
      }
      if (mode === "network") {
        let hub: MemoryNode | null = null;
        try {
          hub = await store.getNodeByLabel(scope === "all" ? "project" : scope, HUB_LABEL);
        } catch {
          // A missing hub is reported below.
        }
        if (!hub) return `No hub found for scope=${scope}. Create via project_hub(mode="set", label="${HUB_LABEL}", ...) or ensureProjectHub seeder.`;
        const all = await store.listNodes(scope, undefined, 50, 0, false, scope === "project" ? store.projectName : undefined);
        // R6: hub children from node_edges (edge truth) — one batch lookup,
        // not per-node cache reads. Edges store resolved ids (replaceParentEdges
        // resolves id-or-label at write; the R1 resolver backfills pending labels
        // when the hub is created), so the old raw-label fallback is gone.
        const parentMap = await store.getParentsMany(all.map((n) => n.id), scope);
        const children = all.filter((n) => (parentMap.get(n.id) ?? []).includes(hub.id));
        const digest = [
          `Hub: ${hub.label} (${hub.id.slice(0, 8)}) — ${hub.content.slice(0, 200)}`,
          `Children (${children.length}):`,
          ...children.slice(0, 15).map((c) => `- ${c.label} [${c.type}] ${c.summary ?? c.content.slice(0, 80)} keywords:${c.keywords ?? "-"} parent_ids:${(parentMap.get(c.id) ?? c.parentIds ?? []).join(",").slice(0, 60)}`),
          children.length > 15 ? `... +${children.length - 15} more (use project_hub search)` : "",
          `DOT: dot:hub-network digraph { hub -> ${children.slice(0, 8).map((c) => c.label ?? c.id.slice(0, 6)).join("; hub -> ")} }`,
        ].join("\n");
        return digest.slice(0, 1500);
      }
      throw new Error(`Unknown mode ${mode}`);
    },
  });
  return t;
}
