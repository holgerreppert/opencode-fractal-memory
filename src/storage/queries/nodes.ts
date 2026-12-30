import { Database } from "bun:sqlite";
import { randomUUID, createHash } from "node:crypto";
import type { SqliteNode } from "./base";
import { embeddingToBlob, rowToNode } from "./base";
import type { MemoryScope, MemoryNodeLevel, MemoryNode, MemoryCategory, CreateNodeInput } from "../types";
import { getHNSWIndex } from "../../infrastructure/vector/hnsw-index";
import { z } from "zod";
import { memLog } from "../../logging";
import {
  resolveNodeCategory, resolveNodeSupertype, resolveNodeDomain,
  autoGenerateMetadata, validateLabel,
} from "./type-metadata";
import { tokenize } from "../utils";
import { updateBM25Index } from "./search-helpers";
import { addEdge, wouldCreateParentCycle, resolveEdgeTarget, resolvePendingParentLabels } from "./node-edges";

const CreateNodeSchema = z.object({
  scope: z.enum(["global", "project"]),
  label: z.string().optional(),
  content: z.string(),
  summary: z.string().nullable().optional(),
  keywords: z.string().nullable().optional(),
  level: z.number().int().min(0).max(5).optional(),
  parentIds: z.array(z.string()).nullable().optional(),
  embedding: z.array(z.number()).nullable().optional(),
  embeddingSegments: z.array(z.array(z.number())).nullable().optional(),
  importance: z.number().min(0).max(2).optional(),
  type: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  supertype: z.string().nullable().optional(),
  tags: z.array(z.string()).nullable().optional(),
  // required + non-empty: mirrors CreateNodeInput.source (L2 enforcement —
  // queryCreateNode also pre-guards with an AGENTS.md-pointing error)
  source: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  sticky: z.boolean().optional(),
  ttlDays: z.number().int().nullable().optional(),
  confidence: z.number().min(0).max(2).optional(),
  verificationCount: z.number().int().min(0).optional(),
  usefulnessScore: z.number().min(0).max(5).optional(),
  timesUsed: z.number().int().min(0).optional(),
  timesHelpful: z.number().int().min(0).optional(),
  domain: z.string().nullable().optional(),
  projectName: z.string().nullable().optional(),
  derivedFrom: z.array(z.string()).nullable().optional(),
  derivation: z.string().nullable().optional(),
  status: z.enum(["active", "proposed", "superseded"]).nullable().optional(),
  validFrom: z.number().nullable().optional(),
  validUntil: z.number().nullable().optional(),
  supersedesId: z.string().nullable().optional(),
  contentHash: z.string().nullable().optional(),
  subtask: z.enum(["analysis", "localization", "editing", "validation"]).nullable().optional(),
});

const STOPWORDS = new Set(["the","a","an","and","or","but","in","on","at","to","for","of","with","by","is","are","was","were","be","been","has","have","had","do","does","did","will","would","should","could","can","this","that","these","those","it","its","as","from","about","into","through","after","before","between","under","again","further","then","once","here","there","when","where","why","how","all","any","both","each","few","more","most","other","some","such","no","nor","not","only","own","same","so","than","too","very","just","because","also","into","via","using","use","used","with","within"]);

function generateFallbackSummary(content: string): string {
  const first = content.split(/[.!?\n]/).find(s => s.trim().length > 20) ?? content;
  return first.trim().slice(0, 220);
}

function generateFallbackKeywords(content: string, label?: string | null, summary?: string | null): string {
  const text = [label ?? "", summary ?? "", content].join(" ");
  const toks = tokenize(text);
  const freq = new Map<string, number>();
  for (const t of toks) {
    if (t.length < 3 || STOPWORDS.has(t)) continue;
    if (/^\d+$/.test(t)) continue;
    freq.set(t, (freq.get(t) ?? 0) + 1);
  }
  const sorted = [...freq.entries()].sort((a,b) => b[1]-a[1]).slice(0, 10).map(([k]) => k);
  return sorted.join(", ");
}

export function queryListProjectNames(db: Database, scope: MemoryScope): string[] {
  const rows = db.prepare(
    "SELECT DISTINCT project_name FROM memory_nodes WHERE scope = ? AND project_name IS NOT NULL AND project_name != '' ORDER BY project_name COLLATE NOCASE"
  ).all(scope) as Array<{ project_name: string }>;
  return rows.map((r) => r.project_name);
}

export async function queryListNodes(
  db: Database,
  scope: MemoryScope,
  level?: MemoryNodeLevel,
  limit = 50,
  offset = 0,
  includeExpired = false,
  projectName?: string,
  category?: MemoryCategory
): Promise<MemoryNode[]> {
  let query = "SELECT * FROM memory_nodes";
  const params: (string | number)[] = [];
  
  const conditions: string[] = [];
  conditions.push("scope = ?");
  params.push(scope);
  
  if (level !== undefined) {
    conditions.push("level = ?");
    params.push(level);
  }

  if (projectName !== undefined) {
    conditions.push("project_name = ?");
    params.push(projectName);
  }

  if (category !== undefined) {
    conditions.push("category = ?");
    params.push(category);
  }

  if (!includeExpired) {
    conditions.push("(expires_at IS NULL OR expires_at > ?)");
    params.push(Date.now());
  }
  // Exclude superseded nodes by default (provenance lifecycle)
  conditions.push("(status IS NULL OR status != 'superseded')");
  
  if (conditions.length > 0) {
    query += " WHERE " + conditions.join(" AND ");
  }
  
  query += " ORDER BY importance DESC, created_at DESC";
  query += " LIMIT ? OFFSET ?";
  params.push(limit, offset);
  
  const rows = db.query(query).all(...params) as SqliteNode[];
  return rows.map(rowToNode);
}

export async function queryGetNode(db: Database, id: string): Promise<MemoryNode | null> {
  const row = db.query("SELECT * FROM memory_nodes WHERE id = ?").get(id) as SqliteNode | null;
  if (!row) return null;
  return rowToNode(row);
}

export async function queryGetNodeByLabel(db: Database, scope: MemoryScope, label: string, includeExpired = false): Promise<{ id: string } | null> {
  const safeLabel = validateLabel(label);
  const sql = includeExpired
    ? "SELECT id FROM memory_nodes WHERE label = ? AND scope = ?"
    : "SELECT id FROM memory_nodes WHERE label = ? AND scope = ? AND (expires_at IS NULL OR expires_at > ?)";
  const params: (string | number)[] = includeExpired ? [safeLabel, scope] : [safeLabel, scope, Date.now()];
  const row = db.query(sql).get(...params) as { id: string } | null;
  return row;
}

export async function queryGetNodeByLabelFull(db: Database, scope: MemoryScope, label: string, includeExpired = false): Promise<MemoryNode> {
  const safeLabel = validateLabel(label);
  const sql = includeExpired
    ? "SELECT * FROM memory_nodes WHERE label = ? AND scope = ?"
    : "SELECT * FROM memory_nodes WHERE label = ? AND scope = ? AND (expires_at IS NULL OR expires_at > ?)";
  const params: (string | number)[] = includeExpired ? [safeLabel, scope] : [safeLabel, scope, Date.now()];
  const row = db.query(sql).get(...params) as SqliteNode | null;

  if (!row) {
    throw new Error(`Memory node not found: ${scope}:${safeLabel}`);
  }

  db.run("UPDATE memory_nodes SET access_count = access_count + 1, last_accessed = ? WHERE id = ?", [Date.now(), row.id]);
  return { ...rowToNode(row), accessCount: row.access_count + 1 };
}

/** Batch by-id fetch (mirrors getNodeByLabel default: expired excluded, no access-count bump). */
export async function queryGetNodesByIds(db: Database, ids: string[], now = Date.now()): Promise<MemoryNode[]> {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  const rows = db.query(
    `SELECT * FROM memory_nodes WHERE id IN (${placeholders}) AND (expires_at IS NULL OR expires_at > ?)`,
  ).all(...ids, now) as SqliteNode[];
  return rows.map(rowToNode);
}

/** Batch by-label fetch within one scope (mirrors getNodeByLabel default: expired excluded, no access-count bump). Invalid labels are skipped — the caller falls back to a synthetic candidate for them. */
export async function queryGetNodesByLabels(db: Database, scope: MemoryScope, labels: string[], includeExpired = false): Promise<MemoryNode[]> {
  const safeLabels: string[] = [];
  for (const l of labels) {
    try { safeLabels.push(validateLabel(l)); } catch { /* skip invalid — caller handles as not-found */ }
  }
  if (safeLabels.length === 0) return [];
  const placeholders = safeLabels.map(() => "?").join(",");
  const sql = includeExpired
    ? `SELECT * FROM memory_nodes WHERE scope = ? AND label IN (${placeholders})`
    : `SELECT * FROM memory_nodes WHERE scope = ? AND label IN (${placeholders}) AND (expires_at IS NULL OR expires_at > ?)`;
  const params: (string | number)[] = includeExpired ? [scope, ...safeLabels] : [scope, ...safeLabels, Date.now()];
  const rows = db.query(sql).all(...params) as SqliteNode[];
  return rows.map(rowToNode);
}

export async function queryGetNodeByPrefix(db: Database, prefix: string): Promise<MemoryNode | null> {
  const rows = db.query("SELECT * FROM memory_nodes WHERE id LIKE ?").all(`${prefix}%`) as SqliteNode[];
  
  if (rows.length === 1) {
    const row = rows[0]!;
    db.run("UPDATE memory_nodes SET access_count = access_count + 1, last_accessed = ? WHERE id = ?", [Date.now(), row.id]);
    return rowToNode(row);
  }
  
  if (rows.length > 1) {
    throw new Error(`Ambiguous ID prefix "${prefix}" matches ${rows.length} nodes. Use full ID.`);
  }
  return null;
}

export async function queryCreateNode(
  db: Database,
  node: CreateNodeInput,
  storeLinks: (scope: MemoryScope, id: string, content: string) => Promise<void>,
  updateLinksForNewNode: (scope: MemoryScope, label: string, id: string) => Promise<void>,
  updateBM25Index: (db: Database, id: string, content: string, label: string | undefined, scope: MemoryScope, summary?: string | null, keywords?: string | null) => void
): Promise<MemoryNode> {
  // L2 enforcement (plan:enforce-node-creation-invariants): provenance is
  // mandatory — CreateNodeInput.source is required at the type level, and
  // this guard backstops JS callers / casts that bypass the compiler.
  // Never default silently: a missing source is a bug, not a value.
  if (typeof node.source !== "string" || node.source.trim() === "") {
    throw new Error(
      `queryCreateNode: "source" is required — AGENTS.md mandates source on ALL node creation ` +
      `(manual | tool_result | auto_extract | web_search | reflection | llm_compress; tests: "test"). ` +
      `label=${node.label ?? "<none>"}`
    );
  }
  CreateNodeSchema.parse(node);
  const now = Date.now();
  const id = randomUUID();
  const sticky = node.type === "dot" ? 1 : (node.type === "skill" ? 1 : (node.sticky ? 1 : 0));
  const resolvedCategory = node.category !== undefined ? node.category : resolveNodeCategory(node.type ?? null);
  const resolvedSupertype = node.supertype !== undefined ? node.supertype : resolveNodeSupertype(node.type ?? null);
  const resolvedDomain = node.domain !== undefined ? node.domain : resolveNodeDomain(node.type ?? null);
  const ttlDays = node.ttlDays ?? (resolvedCategory === "episodic" ? 30 : null);
  const expiresAt = ttlDays ? now + ttlDays * 86400000 : null;
  const confidence = node.confidence ?? 0.5;
  const usefulnessScore = node.usefulnessScore ?? 0;
  const timesUsed = node.timesUsed ?? 0;
  const timesHelpful = node.timesHelpful ?? 0;
  const resolvedMetadata = node.metadata ?? autoGenerateMetadata(node.type ?? null);
  const resolvedTags = node.tags !== undefined ? node.tags : (resolvedMetadata?.tags as string[] | undefined) ?? null;
  const derivedFrom = node.derivedFrom ?? null;
  const derivation = node.derivation ?? null;
  const status = node.status ?? "active";
  const validFrom = node.validFrom ? (node.validFrom instanceof Date ? node.validFrom.getTime() : node.validFrom) : now;
  const validUntil = node.validUntil ? (node.validUntil instanceof Date ? node.validUntil.getTime() : node.validUntil) : null;
  const supersedesId = node.supersedesId ?? null;
  const contentHash = node.contentHash ?? createHash("sha256").update(node.content).digest("hex");
  const subtask = node.subtask ?? null;
  const autoSummary = node.summary ?? generateFallbackSummary(node.content);
  const autoKeywords = node.keywords ?? generateFallbackKeywords(node.content, node.label ?? null, autoSummary);

  db.run(
    "INSERT INTO memory_nodes (id, scope, label, content, summary, keywords, level, parent_ids, embedding, embedding_blob, embedding_segments, created_at, updated_at, importance, access_count, last_accessed, type, category, supertype, domain, tags, source, metadata, sticky, ttl_days, expires_at, confidence, verification_count, usefulness_score, times_used, times_helpful, project_name, derived_from, derivation, status, valid_from, valid_until, supersedes_id, content_hash, subtask) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      node.scope,
      node.label ?? "",
      node.content,
      autoSummary ?? null,
      autoKeywords ?? null,
      node.level ?? 0,
      node.parentIds ? JSON.stringify(node.parentIds) : null,
      node.embedding ? JSON.stringify(node.embedding) : null,
      node.embedding ? embeddingToBlob(node.embedding) : null,
      node.embeddingSegments ? JSON.stringify(node.embeddingSegments) : null,
      now,
      now,
      node.importance ?? 0.5,
      0,
      null,
      node.type ?? null,
      resolvedCategory,
      resolvedSupertype,
      resolvedDomain,
      resolvedTags ? JSON.stringify(resolvedTags) : null,
      node.source ?? null,
      resolvedMetadata ? JSON.stringify(resolvedMetadata) : null,
      sticky,
      ttlDays,
      expiresAt,
      confidence,
      node.verificationCount ?? 0,
      usefulnessScore,
      timesUsed,
      timesHelpful,
      node.projectName ?? null,
      derivedFrom ? JSON.stringify(derivedFrom) : null,
      derivation,
      status,
      validFrom,
      validUntil,
      supersedesId,
      contentHash,
      subtask,
    ],
  );

  // Contradiction / supersession: for fact/decision/knowledge with same label, overlapping tags → mark older active as superseded
  if (node.label && ["fact", "decision", "knowledge", "convention", "lesson"].includes(node.type ?? "")) {
    try {
      const existing = db.query("SELECT id, tags FROM memory_nodes WHERE label = ? AND scope = ? AND status = 'active' AND id != ?").all(node.label, node.scope, id) as Array<{ id: string; tags: string | null }>;
      for (const row of existing) {
        const oldTags: string[] = row.tags ? JSON.parse(row.tags) : [];
        const newTags: string[] = resolvedTags ?? [];
        const overlap = newTags.length === 0 || oldTags.length === 0 ? false : newTags.some(t => oldTags.includes(t));
        // supersede if tags overlap or both have no tags but same label+type
        if (overlap || (resolvedTags === null && row.tags === null)) {
          db.run("UPDATE memory_nodes SET status = 'superseded', valid_until = ? WHERE id = ?", [now, row.id]);
          db.run("UPDATE memory_nodes SET supersedes_id = ? WHERE id = ?", [row.id, id]);
          memLog("info", "provenance", "superseded", { oldId: row.id, newId: id, label: node.label, type: node.type });
        }
      }
    } catch (e) {
      memLog("warn", "provenance", "supersession check failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  // Store links
  await storeLinks(node.scope, id, node.content);
  if (node.label) {
    await updateLinksForNewNode(node.scope, node.label, id);
  }

  // Dual-write node_edges (v42): parent_ids cache stays authoritative for reads,
  // edges become the graph source of truth (Phase 6.3 switches readers later).
  // Unresolved labels → skip edge, leave parent_ids JSON untouched (cache behavior unchanged).
  if (node.parentIds && node.parentIds.length > 0) {
    const resolved = node.parentIds
      .map((p) => resolveEdgeTarget(db, p))
      .filter((x): x is string => x !== null && x !== id);
    if (resolved.length > 0) {
      if (wouldCreateParentCycle(db, id, resolved)) {
        throw new Error(`cycle rejected: parents of new node ${id} already reach it`);
      }
      for (const parentId of resolved) addEdge(db, id, parentId, "parent");
    }
  }

  // Forward refs (R1) — AFTER this node's own parent edges above: a stale
  // referrer's new edge could cycle back through this node, and that skip
  // (not this create) must be what fails closed.
  if (node.label) {
    resolvePendingParentLabels(db, node.label, id);
  }

  updateBM25Index(db, id, node.content, node.label, node.scope, autoSummary ?? null, autoKeywords ?? null);

  // HNSW add is outside transaction (in-memory) — one point per segment
  const hnsw = getHNSWIndex();
  if (node.embedding) {
    await hnsw.addNode(node.scope, id, node.embedding);
  }
  if (node.embeddingSegments && node.embeddingSegments.length > 0) {
    for (const seg of node.embeddingSegments) {
      await hnsw.addNode(node.scope, id, seg);
    }
  }

  return {
    id,
    scope: node.scope,
    label: node.label ?? null,
    content: node.content,
    summary: autoSummary ?? null,
    keywords: autoKeywords ?? null,
    level: node.level ?? 0,
    parentIds: node.parentIds ?? null,
    embedding: node.embedding ?? null,
    embeddingSegments: node.embeddingSegments ?? null,
    createdAt: new Date(now),
    updatedAt: new Date(now),
    importance: node.importance ?? 0.5,
    accessCount: 0,
    lastAccessed: null,
    type: node.type ?? null,
    category: resolvedCategory,
    supertype: resolvedSupertype,
    domain: resolvedDomain,
    tags: resolvedTags,
    source: node.source ?? null,
    metadata: node.metadata ?? null,
    sticky: Boolean(sticky),
    ttlDays,
    expiresAt: expiresAt ? new Date(expiresAt) : null,
    confidence: node.confidence ?? 0.5,
    lastVerified: null,
    verificationCount: node.verificationCount ?? 0,
    usefulnessScore: node.usefulnessScore ?? 0,
    timesUsed: node.timesUsed ?? 0,
    timesHelpful: node.timesHelpful ?? 0,
    projectName: node.projectName ?? null,
    derivedFrom: derivedFrom,
    derivation: derivation,
    status: status as "active" | "proposed" | "superseded",
    validFrom: new Date(validFrom),
    validUntil: validUntil ? new Date(validUntil) : null,
    supersedesId: supersedesId,
    contentHash: contentHash,
    subtask: subtask,
  };
}

type FieldMapping = (value: unknown) => [string, (string | number | Buffer | null)][];

const UPDATE_FIELDS: Record<string, FieldMapping> = {
  content: (v) => [["content = ?", v as string]],
  summary: (v) => [["summary = ?", v as string | null]],
  keywords: (v) => [["keywords = ?", v as string | null]],
  level: (v) => [["level = ?", v as number]],
  parentIds: (v) => [["parent_ids = ?", v ? JSON.stringify(v) : null]],
  importance: (v) => [["importance = ?", v as number]],
  type: (v) => [["type = ?", v as string | null]],
  category: (v) => [["category = ?", v as string | null]],
  supertype: (v) => [["supertype = ?", v as string | null]],
  domain: (v) => [["domain = ?", v as string | null]],
  tags: (v) => [["tags = ?", v ? JSON.stringify(v) : null]],
  source: (v) => [["source = ?", v as string | null]],
  metadata: (v) => [["metadata = ?", v ? JSON.stringify(v) : null]],
  embedding: (v) => [
    ["embedding = ?", v ? JSON.stringify(v) : null],
    ["embedding_blob = ?", v ? embeddingToBlob(v as number[]) : null],
  ],
  embeddingSegments: (v) => [
    ["embedding_segments = ?", v ? JSON.stringify(v) : null],
  ],
  sticky: (v) => [["sticky = ?", v ? 1 : 0]],
  ttlDays: (v) => {
    const now = Date.now();
    return [
      ["ttl_days = ?", v as number | null],
      ["expires_at = ?", v ? now + (v as number) * 86400000 : null],
    ];
  },
  confidence: (v) => [["confidence = ?", v as number]],
  usefulnessScore: (v) => [["usefulness_score = ?", v as number]],
  timesHelpful: (v) => [["times_helpful = ?", v as number]],
  derivedFrom: (v) => [["derived_from = ?", v ? JSON.stringify(v) : null]],
  derivation: (v) => [["derivation = ?", v as string | null]],
  status: (v) => [["status = ?", v as string | null]],
  validFrom: (v) => [["valid_from = ?", v ? (v instanceof Date ? v.getTime() : v as number) : null]],
  validUntil: (v) => [["valid_until = ?", v ? (v instanceof Date ? v.getTime() : v as number) : null]],
  supersedesId: (v) => [["supersedes_id = ?", v as string | null]],
  contentHash: (v) => [["content_hash = ?", v as string | null]],
  subtask: (v) => [["subtask = ?", v as string | null]],
};

export async function queryUpdateNode(
  db: Database,
  id: string,
  updates: Partial<Pick<MemoryNode, "content" | "summary" | "keywords" | "level" | "parentIds" | "importance" | "type" | "category" | "supertype" | "domain" | "tags" | "source" | "metadata" | "embedding" | "embeddingSegments" | "sticky" | "ttlDays" | "confidence" | "verificationCount" | "usefulnessScore" | "timesHelpful" | "derivedFrom" | "derivation" | "status" | "validFrom" | "validUntil" | "supersedesId" | "contentHash" | "subtask">>
): Promise<void> {
  // Summary: regenerate when content changes and no summary was provided
  // (mandatory short summary). Keywords follow a FILL-IF-MISSING policy
  // (decision 2026-12-24, policy "a"): curated keywords are never clobbered
  // by a content-only update — they are generated only when the row has none.
  if (updates.content !== undefined) {
    if (updates.summary === undefined) {
      (updates as unknown as Record<string, unknown>).summary = generateFallbackSummary(updates.content as string);
    }
    if (updates.keywords === undefined) {
      const existing = db.query("SELECT label, summary, keywords FROM memory_nodes WHERE id = ?").get(id) as { label: string | null; summary: string | null; keywords: string | null } | null;
      const existingKeywords = existing?.keywords;
      const hasCuratedKeywords = existingKeywords != null && existingKeywords.trim() !== "";
      if (!hasCuratedKeywords) {
        const labelForKw = existing?.label ?? null;
        const summaryForKw = (updates.summary as string | null) ?? existing?.summary ?? null;
        (updates as unknown as Record<string, unknown>).keywords = generateFallbackKeywords(updates.content as string, labelForKw, summaryForKw);
      }
    }
  }
  const setClauses: string[] = ["updated_at = ?"];
  const params: (string | number | Buffer | null)[] = [Date.now()];

  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    const field = UPDATE_FIELDS[key];
    if (!field) continue;
    for (const [clause, param] of field(value)) {
      setClauses.push(clause);
      params.push(param);
    }
  }

  params.push(id);
  db.run(
    `UPDATE memory_nodes SET ${setClauses.join(", ")} WHERE id = ?`,
    params as (string | number | Buffer | null)[],
  );
  // Reindex BM25 if lexical fields changed (summary/keywords are now BM25-indexed ×2 weight for keywords)
  if (updates.content !== undefined || updates.summary !== undefined || updates.keywords !== undefined || (updates as unknown as Record<string, unknown>).label !== undefined) {
    const row = db.query("SELECT scope, content, label, summary, keywords FROM memory_nodes WHERE id = ?").get(id) as { scope: string; content: string; label: string | null; summary: string | null; keywords: string | null } | null;
    if (row) {
      try { updateBM25Index(db, id, row.content, row.label ?? undefined, row.scope, row.summary, row.keywords); } catch { /* ignore reindex errors */ }
    }
  }
}

export async function queryDeleteNode(db: Database, id: string): Promise<void> {
  db.run("DELETE FROM memory_nodes WHERE id = ?", [id]);
}
