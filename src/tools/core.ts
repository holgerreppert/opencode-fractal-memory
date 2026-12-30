import { tool } from "../tools/define-tool";
import type { MemoryScope, MemoryStore } from "../storage/sqlite";
import { generateEmbedding } from "../infrastructure/llm/embeddings";
import { memLog, getSessionId } from "../logging";
import { recordRateDownvote } from "../application/rate-dedup";
import { onNodeCreated } from "../storage/auto-edges";
import { resolveNode, resolveNodeByLabel, wrapWithContextWarning, wrapWithTracking, normalizeScope, stripScopePrefix } from "./shared";

// Try to generate embedding, returning null on failure instead of throwing
async function tryGenerateEmbedding(
  content: string,
  logContext?: string
): Promise<number[] | null> {
  try {
    return await generateEmbedding(content);
  } catch (err) {
    if (logContext) {
      memLog("warn", "embeddings", `${logContext}:`, { error: err instanceof Error ? err.message : err });
    }
    return null;
  }
}

// Normalize content: convert literal escape sequences to actual characters
function normalizeContent(content: string): string {
  if (!content) return content;
  return content
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\r/g, '\r')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

export function MemoryList(store: MemoryStore) {
  const t = tool({
    description: "List available memory nodes (content, level, importance).",
    args: {
      scope: tool.schema.enum(["all", "global", "project"]).optional(),
      level: tool.schema.number().int().nonnegative().optional(),
      limit: tool.schema.number().int().positive().optional().describe("Max nodes to return (default 50)"),
      type_filter: tool.schema.string().optional().describe("Only return nodes of this type (e.g. storedcontext, lesson)"),
      project_name: tool.schema.string().optional().describe("Filter to a specific project (if omitted, searches both global and project scopes)"),
    },
    async execute(args) {
      const scope = normalizeScope(args.scope);
      const level = args.level as import("../memory").MemoryNodeLevel | undefined;
      const projectName = args.project_name ?? (scope === "project" ? store.projectName : undefined);
      const limit = typeof args.limit === "number" && args.limit > 0 ? args.limit : 50;
      const nodes = await store.listNodes(scope, level, limit, 0, false, projectName);
      const typeFilter = args.type_filter as string | undefined;
      const filtered = typeFilter ? nodes.filter((n) => n.type === typeFilter) : nodes;
      if (filtered.length === 0) {
        return typeFilter ? `No memory nodes found with type=${typeFilter}.` : "No memory nodes found.";
      }

      const result = filtered
        .map(
          (n) =>
            `${n.scope}:${n.id} ${n.label ? `(label: ${n.label})` : ""}\n  level=${n.level} importance=${n.importance.toFixed(2)} access=${n.accessCount}\n  type=${n.type ?? "none"} domain=${n.domain ?? "unset"}\n  ${n.content.slice(0, 100)}${n.content.length > 100 ? "..." : ""}`,
        )
        .join("\n\n");
      
      return wrapWithContextWarning(result);
    },
  });
  return wrapWithTracking(t, store, "memory_list");
}

export function MemorySet(store: MemoryStore) {
  const t = tool({
    description: "Create or update a memory node. If label is provided and a node with that label exists, updates it instead of creating new. Embeddings are auto-generated for semantic search (use no_embedding=true to disable). Use sticky=true to prevent a node from being compressed. Use type='dot' to store Graphviz DOT source (rendered as ◈ Open Diagram in management app; label must start with 'dot:'). **MANDATORY: every node must have a short summary (1-2 lines, 150-220 chars) and keywords (5-10 comma-separated tokens) — both are BM25-indexed (keywords ×2 weight) for hub network search; auto-generated if omitted but explicit is preferred.** Worth storing: architecture decisions (why), bug root causes, project conventions, user preferences, config workarounds, anti-patterns, dot diagrams for architecture/code-flow. Skip: code content (already in files), verbose logs, ephemeral chat details.",
    args: {
      scope: tool.schema.enum(["global", "project"]).optional(),
      label: tool.schema.string().optional().describe("Unique label, e.g. fact:auth-decision — bare label only, never prefix project:/global:"),
      content: tool.schema.string(),
      summary: tool.schema.string().optional().describe("Short 1-2 line summary (150-220 chars) — BM25-indexed; auto-generated from first sentence if omitted"),
      keywords: tool.schema.string().optional().describe("Comma-separated keywords (5-10 tokens, e.g. 'svelte,skeleton,AppShell,brain,GLBLoader') — BM25-indexed ×2 weight for hub network lexical search; auto-generated from content+label if omitted"),
      level: tool.schema.number().int().nonnegative().optional(),
      parent_ids: tool.schema.string().optional(),
      importance: tool.schema.number().optional().describe("Importance on a 0-2 scale (default 0.5) — NOT 0-100; out-of-range values are clamped"),
      type: tool.schema.enum(["event", "episode", "concept", "summary", "core", "note", "skill", "playbook", "fact", "lesson", "knowledge", "storedcontext", "contexthistory", "dot", "workflow"]).optional().describe("Node type. 'dot' = Graphviz DOT source (label must start with 'dot:', forces sticky, no embedding). 'workflow' = transferable procedure/insight. 'lesson' = distilled failure. 'knowledge' = work summary."),
      domain: tool.schema.enum(["architecture", "operations", "knowledge", "rules", "history", "patterns", "preferences"]).optional().describe("Domain for memory classification — auto-derived from type if omitted"),
      ttl_days: tool.schema.number().int().min(0).optional(),
      no_embedding: tool.schema.boolean().optional(),
      sticky: tool.schema.boolean().optional(),
      usefulness_score: tool.schema.number().min(0).max(5).optional(),
      metadata: tool.schema.string().optional(),
    },
    async execute(args) {
      const scope = normalizeScope(args.scope, "project") as MemoryScope;
      const isDotNode = args.type === "dot";
      const sticky = isDotNode ? true : (args.sticky ?? false);
      const noEmbedding = isDotNode ? true : (args.no_embedding ?? false);
      const ttlDays = args.ttl_days ?? undefined;
      let metadata: Record<string, unknown> | null = null;
      if (args.metadata) {
        try {
          metadata = JSON.parse(args.metadata);
        } catch {
          throw new Error("metadata must be a valid JSON string");
        }
      }
      
      // Parsed once — used by BOTH the update and create paths. The update
      // path previously ignored parent_ids entirely (hub "relink via
      // parent_ids" silently no-opped on existing nodes).
      const parentIds = args.parent_ids ? args.parent_ids.split(",").map(s => s.trim()).filter(Boolean) : null;

      if (args.label) {
        // Forgiving: accept "project:x"/"global:x" written as one string.
        const label = stripScopePrefix(args.label);
        try {
          const existing = await store.getNodeByLabel(scope, label);
          const embedding = noEmbedding ? null : await tryGenerateEmbedding(args.content, "Failed to regenerate embedding on update");
          const updates: Parameters<typeof store.updateNode>[1] = {
            content: normalizeContent(args.content),
            ...(args.summary !== undefined ? { summary: args.summary } : {}),
            ...(args.keywords !== undefined ? { keywords: args.keywords } : {}),
            ...(args.level !== undefined ? { level: args.level as 0 | 1 | 2 | 3 | 4 | 5 } : {}),
            ...(args.type !== undefined ? { type: args.type } : {}),
            ...(args.domain !== undefined ? { domain: args.domain } : {}),
            ...(parentIds !== null ? { parentIds } : {}),
            sticky,
            ...(embedding !== null ? { embedding } : {}),
            ...(metadata !== null ? { metadata } : {}),
          };
          
          if (args.usefulness_score !== undefined) {
            (updates as Record<string, unknown>).usefulnessScore = args.usefulness_score;
          }
          if (ttlDays !== undefined) {
            (updates as Record<string, unknown>).ttlDays = ttlDays;
          }
          
          await store.updateNode(existing.id, updates);
          return `Updated memory node ${existing.id.slice(0,8)} (${scope}:${args.label})${sticky ? " [sticky]" : ""}${args.usefulness_score !== undefined ? ` usefulness: ${args.usefulness_score}/5` : ""}${embedding ? " (embedding refreshed)" : ""}${metadata ? " (metadata set)" : ""}.`;
        } catch {
          // Node doesn't exist, will create new
        }
      }
      
      const embedding = noEmbedding ? null : await tryGenerateEmbedding(args.content, "Failed to generate embedding");
      // Forgiving: agents pass 0-100 or 0-1 scales; schema max is 2. Clamp
      // instead of failing the whole set with "importance too_big".
      const rawImportance = args.importance ?? 0.5;
      const importance = Math.min(2, Math.max(0, rawImportance));

      const node = await store.createNode({
        scope,
        label: args.label ? stripScopePrefix(args.label) : args.label,
        content: normalizeContent(args.content),
        summary: args.summary ?? null,
        keywords: (args as unknown as { keywords?: string | null }).keywords ?? null,
        level: (args.level ?? 0) as 0 | 1 | 2 | 3 | 4 | 5,
        parentIds,
        embedding,
        importance,
        type: args.type ?? null,
        domain: args.domain as "architecture" | "operations" | "knowledge" | "rules" | "history" | "patterns" | "preferences" | null | undefined,
        metadata,
        sticky,
        ttlDays: ttlDays ?? null,
        // AGENTS.md: source set on ALL node creation. The memory tool is the
        // primary agent write path — "manual" marks agent-authored nodes.
        source: "manual",
      });
      
      const ttlSuffix = ttlDays ? ` [TTL: ${ttlDays}d]` : "";

      const sessionId = getSessionId();
      if (sessionId) {
        onNodeCreated(store, scope, node.id, args.label, args.content, sessionId);
      }

      return `Created memory node ${node.id.slice(0,8)} at level ${node.level}${sticky ? " [sticky]" : ""}${ttlSuffix}${embedding ? " (with embedding)" : " (no embedding)"}.`;
    },
  });
  return wrapWithTracking(t, store, "memory_set");
}

export function MemoryRate(store: MemoryStore) {
  const t = tool({
    description: "Mark a memory node as helpful (helpful=true: timesHelpful +1) or unhelpful (helpful=false: usefulness −0.5, floored at 0), and optionally set its usefulness score (0-5, wins over the vote). Identify the node by label (exact, no project:/global: prefix) or id — at least one is required.",
    args: {
      id: tool.schema.string().optional().describe("Node UUID (preferred) — from search results"),
      label: tool.schema.string().optional().describe("Exact label as stored, e.g. rule:mandatory:memory — do NOT prepend project:/global:"),
      scope: tool.schema.enum(["global", "project"]).optional().describe("Scope of the node (default project) — separate from the label"),
      helpful: tool.schema.boolean().optional(),
      usefulness_score: tool.schema.number().min(0).max(5).optional(),
    },
    async execute(args) {
      const scope = normalizeScope(args.scope, "project") as MemoryScope;
      let nodeId: string | undefined;
      if (args.id) {
        nodeId = args.id;
      } else if (args.label) {
        // Cross-scope: the rating invitation and injected blocks don't carry
        // scope, so a global node must resolve without scope="global".
        const node = await resolveNodeByLabel(store, args.label, scope);
        nodeId = node.id;
      } else {
        throw new Error("Must provide either id or label");
      }
      const updates: Record<string, unknown> = {};
      if (args.usefulness_score !== undefined) {
        updates.usefulnessScore = args.usefulness_score;
      }
      if (args.helpful === true) {
        const node = await store.getNode(nodeId);
        updates.timesHelpful = (node.timesHelpful ?? 0) + 1;
      } else if (args.helpful === false && args.usefulness_score === undefined) {
        // Downvote: gentle, floored — too much negative feedback destroys
        // query value, so one vote can never zero a node from above 0.5.
        // Bug 4 (2026-12-17 report): 15+ repeated downvotes of the same node
        // each reported success while the score sat at 0 — clamp, count, and
        // SAY so, so the agent stops voting and stops expecting an effect.
        const node = await store.getNode(nodeId);
        const before = node.usefulnessScore ?? 0;
        if (before <= 0) {
          const session = getSessionId();
          const count = session ? recordRateDownvote(session, nodeId) : 0;
          return `Node ${nodeId.slice(0, 8)} is already at usefulness 0 (excluded from injection)${count > 0 ? ` — downvoted ${count}× this session` : ""}. No further penalty applied; no need to vote again.`;
        }
        updates.usefulnessScore = Math.max(0, before - 0.5);
      }
      if (Object.keys(updates).length === 0) {
        return "No updates applied.";
      }
      await store.updateNode(nodeId, updates);
      if (args.helpful === false) {
        const session = getSessionId();
        if (session) {
          const count = recordRateDownvote(session, nodeId);
          if (count >= 2) {
            const node = await store.getNode(nodeId).catch(() => null);
            return `Downvoted ${count}× this session → node ${nodeId.slice(0, 8)} usefulness ${node?.usefulnessScore ?? 0}/5. Repeated votes have diminishing effect — nodes at 0 are excluded from injection entirely; no need to keep voting.`;
          }
        }
      }
      const vote = args.helpful === true ? "timesHelpful incremented" : args.helpful === false ? "downvoted (usefulness −0.5)" : "";
      return `Updated node ${nodeId?.slice(0,8)}: ${vote}${args.usefulness_score !== undefined ? ` usefulnessScore set to ${args.usefulness_score}` : ""}`;
    },
  });
  return wrapWithTracking(t, store, "memory_rate");
}

export function MemoryGet(store: MemoryStore) {
  const t = tool({
    description:
      "Get a memory node. Use `id` (UUID shown in search results — NOT the label) OR `label` (e.g. `fact:opencode-fractal-memory-hub`). Pass the label EXACTLY as stored — never prepend `project:`/`global:` (scope is the separate `scope` arg). Default scope: project. For labels, pass scope explicitly when the node is global. Not found? Run memory(mode=\"search\") and copy the returned label verbatim.",
    args: {
      id: tool.schema.string().optional().describe("Node UUID (preferred) — from search/list results"),
      label: tool.schema.string().optional().describe("Exact label as stored, e.g. rule:mandatory:memory — do NOT prepend project:/global:"),
      scope: tool.schema.enum(["global", "project"]).optional().describe("Scope of the node (default project) — separate from the label"),
    },
    async execute(args) {
      const node = await resolveNode(store, args);
      const metaSection = node.metadata ? `\nMetadata:\n${JSON.stringify(node.metadata, null, 2)}` : "";
      const keywords = (node as unknown as { keywords?: string | null }).keywords ?? null;
      const result = `Scope: ${node.scope}
Level: ${node.level}
Type: ${node.type ?? "none"}
Domain: ${node.domain ?? "unset"}
Importance: ${node.importance}
Usefulness: ${node.usefulnessScore ?? 0}/5 (used ${node.timesUsed ?? 0}×, helpful ${node.timesHelpful ?? 0}×)
Access count: ${node.accessCount}
Created: ${node.createdAt.toISOString()}
Updated: ${node.updatedAt.toISOString()}${metaSection}

Content:
${node.content}${node.summary ? "\n\nSummary:\n" + node.summary : ""}${keywords ? "\n\nKeywords (BM25 ×2):\n" + keywords : ""}`;
      
      return wrapWithContextWarning(result);
    },
  });
  return wrapWithTracking(t, store, "memory_get");
}

export function MemoryFetch(store: MemoryStore) {
  const t = tool({
    description: `Fetch a specific memory node by exact label (default scope: project — pass scope="global" for global nodes). Pass the label EXACTLY as stored — never prepend "project:"/"global:" (scope is a separate arg). File summaries are stored with label prefix 'file:' — use memory(mode="search", query="file:<filename>") to find them. For contexthistory nodes (archived conversation), pass slice="m0413" to get ONE archived message instead of the whole chain.`,
    args: {
      label: tool.schema.string().optional().describe("Exact label as stored, e.g. rule:mandatory:memory — do NOT prepend project:/global:"),
      scope: tool.schema.enum(["global", "project"]).optional().describe("Scope of the node (default project) — separate from the label"),
      slice: tool.schema.string().optional().describe('Slice extraction for multi-slice nodes (contexthistory): a message ref like "m0413" (from the receipt/placeholder) or a 1-based position ("3"). Returns only that slice; lists available refs when not found.'),
    },
    async execute(args) {
      const scope = args.scope ?? "project";
      // Forgiving: accept "project:x"/"global:x" written as one string.
      const label = stripScopePrefix(args.label ?? "");

      try {
        const node = await store.getNodeByLabel(scope, label);

        // Bug 9 (2026-12-17 report): contexthistory nodes concatenate many
        // `--- slice mXXXX ---` entries (12k+ chars) — recovering ONE archived
        // message meant searching inside a mega-node. slice= extracts it.
        if (args.slice) {
          const content = node.content ?? "";
          const markers = [...content.matchAll(/^--- slice ([^\s]+) ---$/gm)];
          if (markers.length === 0) {
            return JSON.stringify({ success: false, error: `Node ${label} has no slices (slice extraction only works on multi-slice nodes like contexthistory chains).`, slice: args.slice }, null, 2);
          }
          const want = args.slice.trim();
          let picked: { ref: string; start: number; end: number } | null = null;
          const asIndex = /^\d+$/.test(want) ? Number(want) - 1 : -1;
          for (let i = 0; i < markers.length; i++) {
            const m = markers[i]!;
            const ref = m[1] ?? "";
            const start = m.index ?? 0;
            const end = i + 1 < markers.length ? (markers[i + 1]!.index ?? content.length) : content.length;
            if (ref === want || i === asIndex) { picked = { ref, start, end }; break; }
          }
          if (!picked) {
            const refs = markers.map(m => m[1]).slice(0, 30);
            return JSON.stringify({
              success: false,
              error: `Slice "${want}" not found in ${label}. Available refs (${markers.length}): ${refs.join(", ")}${markers.length > 30 ? ", …" : ""}`,
              slice: want,
            }, null, 2);
          }
          return JSON.stringify({
            success: true,
            node: { id: node.id, label: node.label, scope: node.scope, slice: picked.ref },
            content: content.slice(picked.start, picked.end).trimEnd(),
          }, null, 2);
        }
        
        const recencyScore = node.lastAccessed 
          ? Math.exp(-(Date.now() - node.lastAccessed.getTime()) / (1000 * 60 * 60 * 24))
          : 0;
        
        const keywords = (node as unknown as { keywords?: string | null }).keywords ?? null;
        const result = {
          success: true,
          node: {
            id: node.id,
            label: node.label,
            scope: node.scope,
            level: node.level,
            importance: node.importance,
            usefulnessScore: node.usefulnessScore,
            recencyScore,
            accessCount: node.accessCount,
            timesUsed: node.timesUsed,
            timesHelpful: node.timesHelpful,
            createdAt: node.createdAt.toISOString(),
            updatedAt: node.updatedAt.toISOString(),
            content: node.content,
            summary: node.summary,
            keywords,
          }
        };
        
        return JSON.stringify(result, null, 2);
      } catch {
        const allNodes = await store.listNodes("all");
        const similar = allNodes
          .filter(n => n.label?.toLowerCase().includes(label.toLowerCase()))
          .slice(0, 3)
          .map(n => n.label);
        
        return JSON.stringify({
          success: false,
          error: `Memory node not found: ${args.label}`,
          hint: "Pass the label exactly as stored (no project:/global: prefix). Use memory(mode=\"search\") to find it.",
          suggestions: similar.length > 0 ? similar : undefined
        }, null, 2);
      }
    },
  });
  return wrapWithTracking(t, store, "memory_fetch");
}

export function MemoryReplace(store: MemoryStore) {
  const t = tool({
    description: "Replace content in a memory node. MANDATORY FIRST STEP: re-read the node with memory(mode=\"get\") / memory_fetch and copy oldText EXACTLY (whitespace included) — content changes between reads, and a stale oldText is the #1 failure of this tool. oldText must match the current content verbatim (line-by-line fuzzy match as fallback).",
    args: {
      id: tool.schema.string().optional().describe("Node UUID — from search results"),
      label: tool.schema.string().optional().describe("Exact label as stored — do NOT prepend project:/global:"),
      scope: tool.schema.enum(["global", "project"]).optional().describe("Scope of the node (default project) — separate from the label"),
      oldText: tool.schema.string().describe("EXACT current text to replace — copy verbatim from a fresh memory_get, do not reconstruct from memory"),
      newText: tool.schema.string().describe("Replacement text"),
    },
    async execute(args) {
      const node = await resolveNode(store, args);
      const oldText = args.oldText;
      if (!oldText) {
        throw new Error("oldText is required");
      }
      const content = node.content;

      if (content.includes(oldText)) {
        const updated = content.replace(oldText, args.newText);
        const embedding = await tryGenerateEmbedding(updated);
        await store.updateNode(node.id, { content: updated, embedding });
        return `Updated memory node ${node.id.slice(0,8)}${embedding ? " (embedding refreshed)" : ""}.`;
      }

      const oldLines = oldText.split("\n");
      const oldTrimmedLines = oldLines.map(l => l.trim());
      const contentLines = content.split("\n");

      let matchStart = -1;
      for (let i = 0; i < contentLines.length - oldTrimmedLines.length; i++) {
        let matched = true;
        for (let j = 0; j < oldTrimmedLines.length; j++) {
          const line = contentLines[i + j];
          if (!line || line.trim() !== oldTrimmedLines[j]) {
            matched = false;
            break;
          }
        }
        if (matched) {
          matchStart = i;
          break;
        }
      }

      if (matchStart >= 0) {
        const before = contentLines.slice(0, matchStart);
        const after = contentLines.slice(matchStart + oldTrimmedLines.length);
        const newLines = args.newText.split("\n");
        const updated = [...before, ...newLines, ...after].join("\n");
        const embedding = await tryGenerateEmbedding(updated);
        await store.updateNode(node.id, { content: updated, embedding });
        return `Updated memory node ${node.id.slice(0,8)} (fuzzy match)${embedding ? " (embedding refreshed)" : ""}.`;
      }

      throw new Error(`Old text not found in node ${node.id}. Re-read the node with memory(mode="get") to get exact content.`);
    },
  });
  return wrapWithTracking(t, store, "memory_replace");
}

export function MemoryDelete(store: MemoryStore) {
  const t = tool({
    description: "Delete a memory node by ID or label.",
    args: {
      id: tool.schema.string().optional(),
      label: tool.schema.string().optional(),
      scope: tool.schema.enum(["global", "project"]).optional(),
    },
    async execute(args) {
      const node = await resolveNode(store, args);
      await store.deleteNode(node.id);
      return `Deleted memory node ${node.id.slice(0,8)}.`;
    },
  });
  return wrapWithTracking(t, store, "memory_delete");
}