import { memLog } from "../../logging";
import { Router } from "../router";
import type { MemoryStore } from "../../domain/ports/MemoryStore";
import { jsonResponse, mapNode } from "./common";

/**
 * Skill-specific API routes for the management app.
 * Skills are memory nodes with type="skill" — these routes provide
 * a focused CRUD + search interface over that subset.
 */
export function registerSkillRoutes(router: Router, store: MemoryStore): void {
  router.get(/^\/api\/skills$/, (_, ctx) => handleSkillList(ctx, store));
  router.get(/^\/api\/skills\/search$/, (_, ctx) => handleSkillSearch(ctx, store));
  router.post(/^\/api\/skills$/, (req, ctx) => handleSkillCreate(req, ctx, store));
  router.put(/^\/api\/skills\/(?<id>[^/]+)$/, (req, ctx) => handleSkillUpdate(req, ctx, store));
  router.delete(/^\/api\/skills\/(?<id>[^/]+)$/, (_, ctx) => handleSkillDelete(ctx, store));
}

async function handleSkillList(ctx: { scope: string; url: URL }, store: MemoryStore): Promise<Response> {
  const limit = parseInt(ctx.url.searchParams.get("limit") || "200", 10);
  // Skills live in global scope primarily, but check both
  const [globalNodes, projectNodes] = await Promise.all([
    store.listNodes("global", undefined, limit),
    store.listNodes("project", undefined, limit),
  ]);
  const allNodes = [...globalNodes, ...projectNodes];
  const skills = allNodes.filter(n => n.type === "skill");
  // Sort by importance desc, then accessCount desc
  skills.sort((a, b) => {
    const impDiff = (b.importance ?? 0) - (a.importance ?? 0);
    if (impDiff !== 0) return impDiff;
    return (b.accessCount ?? 0) - (a.accessCount ?? 0);
  });
  return jsonResponse(skills.map(mapNode));
}

async function handleSkillSearch(ctx: { scope: string; url: URL }, store: MemoryStore): Promise<Response> {
  const q = ctx.url.searchParams.get("q") || "";
  if (!q.trim()) return jsonResponse([]);

  try {
    const { searchNodes } = await import("../../application/search");
    const { generateEmbedding } = await import("../../infrastructure/llm/embeddings");
    const results = await searchNodes(store, generateEmbedding, q, {
      limit: 50,
      mode: "hybrid",
      scope: "all" as never,
      typeFilter: "skill" as never,
    });
    return jsonResponse(results.map(r => ({ ...mapNode(r.node), score: r.score })));
  } catch (e) {
    memLog("error", "management", "[skills] Search error:", { error: e instanceof Error ? e.message : String(e) });
    return jsonResponse({ error: "Search failed" }, 500);
  }
}

async function handleSkillCreate(req: Request, ctx: { scope: string }, store: MemoryStore): Promise<Response> {
  const body = await req.json() as Record<string, unknown>;
  const label = String(body.label || "").trim();
  const content = String(body.content || "").trim();
  if (!label || !content) {
    return jsonResponse({ success: false, error: "label and content are required" }, 400);
  }
  try {
    const node = await store.createNode({
      label,
      content,
      summary: String(body.summary || content.slice(0, 200)),
      keywords: String(body.keywords || label),
      type: "skill",
      scope: "global",
      source: "manual",
      importance: Number(body.importance ?? 0.6),
    });
    memLog("info", "management", `[skills] Created ${label}`);
    return jsonResponse({ success: true, node: mapNode(node) });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return jsonResponse({ success: false, error: msg }, 400);
  }
}

async function handleSkillUpdate(req: Request, ctx: { params: Record<string, string> }, store: MemoryStore): Promise<Response> {
  const nodeId = ctx.params.id!;
  const body = await req.json() as Record<string, unknown>;
  try {
    const updates: Record<string, unknown> = {};
    if (body.label !== undefined) updates.label = String(body.label);
    if (body.content !== undefined) updates.content = String(body.content);
    if (body.summary !== undefined) updates.summary = String(body.summary);
    if (body.keywords !== undefined) updates.keywords = String(body.keywords);
    if (body.importance !== undefined) updates.importance = Number(body.importance);
    if (body.type !== undefined) updates.type = String(body.type);

    // Regenerate embedding if content changed
    if (body.content !== undefined) {
      const existing = await store.getNode(nodeId);
      if (body.content !== existing.content) {
        const { generateEmbeddingWithSegments } = await import("../../infrastructure/llm/embeddings");
        const { primary, segments } = await generateEmbeddingWithSegments(String(body.content));
        updates.embedding = primary;
        updates.embeddingSegments = segments;
      }
    }

    await store.updateNode(nodeId, updates as Parameters<typeof store.updateNode>[1]);
    memLog("info", "management", `[skills] Updated ${nodeId}`);
    return jsonResponse({ success: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return jsonResponse({ success: false, error: msg }, 404);
  }
}

async function handleSkillDelete(ctx: { params: Record<string, string> }, store: MemoryStore): Promise<Response> {
  const nodeId = ctx.params.id!;
  try {
    await store.getNode(nodeId);
    await store.deleteNode(nodeId);
    memLog("info", "management", `[skills] Deleted ${nodeId}`);
    return jsonResponse({ success: true });
  } catch {
    return jsonResponse({ success: false, error: "Skill not found" }, 404);
  }
}
