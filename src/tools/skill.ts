import { tool } from "../tools/define-tool";
import type { MemoryStore } from "../storage/sqlite";
import type { ToolDefinition } from "../tools/define-tool";
import { TOOL_INSTRUCTIONS } from "./tool-instructions";

/**
 * Skill tool — discover, load, create, and update skill nodes (type=skill).
 *
 * Skills are memory nodes with type="skill" that contain reusable instructions
 * for a specific task. This tool provides a focused interface over those nodes:
 *
 *   list   — show all available skills (label + summary)
 *   load   — inject a skill's full content into the conversation
 *   create — create a new skill node
 *   update — update an existing skill node's content
 *
 * The tool delegates to the existing MemoryStore — no new storage layer.
 */

interface SkillNode {
  id: string;
  label: string;
  content: string;
  summary?: string;
  keywords?: string;
  importance?: number;
  accessCount?: number;
}

export function createSkillTool(store: MemoryStore): ToolDefinition {
  return tool({
    description: TOOL_INSTRUCTIONS.skill.description,
    args: {
      mode: tool.schema
        .enum(["list", "load", "create", "update"])
        .describe(TOOL_INSTRUCTIONS.skill.args.mode),
      label: tool.schema
        .string()
        .optional()
        .describe(TOOL_INSTRUCTIONS.skill.args.label),
      content: tool.schema
        .string()
        .optional()
        .describe(TOOL_INSTRUCTIONS.skill.args.content),
      summary: tool.schema
        .string()
        .optional()
        .describe(TOOL_INSTRUCTIONS.skill.args.summary),
      keywords: tool.schema
        .string()
        .optional()
        .describe(TOOL_INSTRUCTIONS.skill.args.keywords),
      query: tool.schema
        .string()
        .optional()
        .describe(TOOL_INSTRUCTIONS.skill.args.query),
    },
    async execute(args) {
      const mode = args.mode as string;

      switch (mode) {
        case "list":
          return handleList(store, args.query);
        case "load":
          return handleLoad(store, args.label);
        case "create":
          return handleCreate(store, args);
        case "update":
          return handleUpdate(store, args);
        default:
          return `Unknown mode: ${mode}. Available modes: list, load, create, update`;
      }
    },
  });
}

async function handleList(store: MemoryStore, query?: string): Promise<string> {
  const nodes = await store.listNodes("all");
  const skills = nodes.filter(
    (n) => n.type === "skill" && n.label !== undefined,
  );

  if (skills.length === 0) {
    return "No skill nodes found. Use skill(mode=\"create\") to create one.";
  }

  // If query provided, do a simple keyword match to filter
  let filtered = skills;
  if (query) {
    const q = query.toLowerCase();
    filtered = skills.filter(
      (n) =>
        n.label?.toLowerCase().includes(q) ||
        n.summary?.toLowerCase().includes(q) ||
        n.content?.toLowerCase().includes(q),
    );
  }

  // Sort by importance descending, then accessCount descending
  filtered.sort((a, b) => {
    const impDiff = (b.importance ?? 0) - (a.importance ?? 0);
    if (impDiff !== 0) return impDiff;
    return (b.accessCount ?? 0) - (a.accessCount ?? 0);
  });

  const lines = filtered.map((n) => {
    const label = n.label ?? "unknown";
    const summary = n.summary ?? "";
    const imp = (n.importance ?? 0).toFixed(2);
    const access = n.accessCount ?? 0;
    return `- ${label} (imp=${imp}, access=${access})${summary ? ` — ${summary}` : ""}`;
  });

  return `Available skills (${filtered.length}/${skills.length}):\n\n${lines.join("\n")}\n\nUse skill(mode="load", label="<label>") to load a skill's full content.`;
}

async function handleLoad(store: MemoryStore, label?: string): Promise<string> {
  if (!label) {
    return "Error: label is required for load mode.";
  }

  let node: Awaited<ReturnType<typeof store.getNodeByLabel>> | null = null;
  try {
    node = await store.getNodeByLabel("global", label);
  } catch {
    // Not found
  }
  if (!node || node.type !== "skill") {
    return `Error: skill node not found with label "${label}". Use skill(mode="list") to see available skills.`;
  }

  const summary = node.summary ? `\n## Summary\n${node.summary}\n` : "";
  const keywords = node.keywords ? `\nKeywords: ${node.keywords}\n` : "";

  return `# Skill: ${node.label}\n${summary}${keywords}\n---\n\n${node.content}`;
}

async function handleCreate(
  store: MemoryStore,
  args: { label?: string | undefined; content?: string | undefined; summary?: string | undefined; keywords?: string | undefined },
): Promise<string> {
  if (!args.label) {
    return "Error: label is required for create mode.";
  }
  if (!args.content) {
    return "Error: content is required for create mode.";
  }

  // Check if already exists
  let existing: Awaited<ReturnType<typeof store.getNodeByLabel>> | null = null;
  try {
    existing = await store.getNodeByLabel("global", args.label);
  } catch {
    // Not found — that's fine, we're creating
  }
  if (existing) {
    return `Error: skill node with label "${args.label}" already exists. Use skill(mode="update") to modify it.`;
  }

  const summary = args.summary ?? args.content.slice(0, 200);
  const keywords = args.keywords ?? args.label;

  const nodeId = await store.createNode({
    label: args.label,
    content: args.content,
    summary,
    keywords,
    type: "skill",
    scope: "global",
    source: "manual",
    importance: 0.6,
  });

  return `Created skill node: ${args.label} (id: ${nodeId})\nUse skill(mode="load", label="${args.label}") to verify.`;
}

async function handleUpdate(
  store: MemoryStore,
  args: { label?: string | undefined; content?: string | undefined; summary?: string | undefined; keywords?: string | undefined },
): Promise<string> {
  if (!args.label) {
    return "Error: label is required for update mode.";
  }

  let node: Awaited<ReturnType<typeof store.getNodeByLabel>> | null = null;
  try {
    node = await store.getNodeByLabel("global", args.label);
  } catch {
    // Not found
  }
  if (!node || node.type !== "skill") {
    return `Error: skill node not found with label "${args.label}". Use skill(mode="create") to create it.`;
  }

  const updates: Record<string, unknown> = {};
  if (args.content !== undefined) updates.content = args.content;
  if (args.summary !== undefined) updates.summary = args.summary;
  if (args.keywords !== undefined) updates.keywords = args.keywords;

  if (Object.keys(updates).length === 0) {
    return "Error: provide at least one of content, summary, or keywords to update.";
  }

  await store.updateNode(node.id, updates);

  return `Updated skill node: ${args.label}\nUse skill(mode="load", label="${args.label}") to verify.`;
}
