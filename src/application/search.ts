import type {
  MemoryCategory,
  MemoryDomain,
  MemoryNode,
  MemoryNodeLevel,
  MemoryNodeType,
  MemoryScope,
  MemorySubtask,
  SearchIntent,
  TaskIntent,
} from "../domain/ports/MemoryStore";
import type { SearchStore, SearchResult } from "../domain/ports/SearchStore";
import type { RankWeights } from "../domain/ranking/weights";
import { DEFAULT_RRF_K } from "../domain/ranking/pipeline";

/**
 * Unified search mode. `hybrid` (default) fuses semantic + BM25 with the
 * feature-weighted linear model. `bm25` and `text` are fast keyword-only
 * paths that never touch the embedding model — useful when embeddings are
 * unavailable or latency matters.
 */
export type SearchMode = "hybrid" | "bm25" | "text";

/**
 * String-first search facade. This is the ONE public search entrypoint for
 * node retrieval across all surfaces (memory tool, MCP, management API,
 * auto-retrieve, seed-rules). It dispatches to the store's underlying
 * retrieval engines and applies the shared RRF/temporal/rerank pipeline.
 *
 * Returns scored results — caller can sort or filter further as needed.
 * The embedding function is injected (not imported) to keep the application
 * layer free of infrastructure dependencies.
 */
export async function searchNodes(
  store: SearchStore,
  embed: (text: string) => Promise<number[]>,
  query: string,
  opts: {
    limit?: number | undefined;
    mode?: SearchMode | undefined;
    scope?: MemoryScope | "all" | undefined;
    projectName?: string | undefined;
    minLevel?: MemoryNodeLevel | undefined;
    maxLevel?: MemoryNodeLevel | undefined;
    minUsefulness?: number | undefined;
    rrfK?: number | undefined;
    rerank?: boolean | undefined;
    rerankMode?: "keyword" | "cross-encoder" | undefined;
    /** Entry-point tag for rerank logging (memory-search / dream-rsi-replay / …). */
    source?: string | undefined;
    featureWeights?: Partial<RankWeights> | undefined;
    temporalHops?: number | undefined;
    intent?: SearchIntent | undefined;
    taskIntent?: TaskIntent | undefined;
    subtask?: MemorySubtask | undefined;
    categoryFilter?: MemoryCategory | undefined;
    domainFilter?: MemoryDomain | undefined;
    typeFilter?: MemoryNodeType | undefined;
    tagsFilter?: string[] | undefined;
  } = {},
): Promise<SearchResult[]> {
  const limit = opts.limit ?? 10;
  const mode = opts.mode ?? "hybrid";
  const scope = opts.scope ?? "all";
  const projectName = opts.projectName;

  const filterOpts = {
    typeFilter: opts.typeFilter,
    tagsFilter: opts.tagsFilter,
    categoryFilter: opts.categoryFilter,
    domainFilter: opts.domainFilter,
    minLevel: opts.minLevel,
    maxLevel: opts.maxLevel,
  };

  if (mode === "bm25") {
    return store.searchBM25(scope, query, { limit, projectName, ...filterOpts });
  }
  if (mode === "text") {
    return store.searchText(scope, query, { limit, projectName, ...filterOpts });
  }

  // Hybrid: embed the query ourselves, then run the full fused pipeline.
  // If embedding fails or yields nothing, degrade to BM25 rather than 0 hits.
  let embedding: number[] = [];
  try {
    embedding = await embed(query);
  } catch {
    embedding = [];
  }
  if (!embedding || embedding.length === 0) {
    return store.searchBM25(scope, query, { limit, projectName, ...filterOpts });
  }

  const options: Parameters<SearchStore["searchByEmbedding"]>[2] = {
    queryText: query,
    rerank: opts.rerank ?? true,
    ...filterOpts,
  };
  if (opts.minUsefulness !== undefined) options!.minUsefulness = opts.minUsefulness;
  // Shipped ranking default: RRF (DEFAULT_RRF_K) applies to every embedding
  // search that doesn't explicitly override; rrfK: 0 = linear opt-out.
  options!.rrfK = opts.rrfK ?? DEFAULT_RRF_K;
  if (opts.projectName !== undefined) options!.projectName = projectName;
  if (opts.temporalHops !== undefined && opts.temporalHops > 0) options!.temporalHops = opts.temporalHops;
  if (opts.intent !== undefined) options!.intent = opts.intent;
  if (opts.taskIntent !== undefined) options!.taskIntent = opts.taskIntent;
  if (opts.subtask !== undefined) options!.subtask = opts.subtask;
  if (opts.rerankMode !== undefined) options!.rerankMode = opts.rerankMode;
  if (opts.source !== undefined) options!.source = opts.source;
  if (opts.featureWeights !== undefined) options!.featureWeights = opts.featureWeights;
  // Only forward when the caller EXPLICITLY asked for a scope — searchNodes
  // defaults opts.scope to "all" for bm25/text, and forwarding that default
  // would widen the legacy hybrid scopes (projectName-derived) to both DBs.
  if (opts.scope !== undefined) options!.scope = opts.scope;

  return store.searchByEmbedding(embedding, limit, options);
}

export type { MemoryScope, MemoryNode, MemoryNodeType, MemoryCategory, MemoryDomain, SearchIntent, MemorySubtask, MemoryNodeLevel, SearchResult };
