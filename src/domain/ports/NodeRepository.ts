import type {
  MemoryScope, MemoryNodeLevel, MemoryNode,
  MemoryCategory, CreateNodeInput, FractalStats, FractalRetrievalResult,
  TemporalEdge,
} from "./MemoryStore";

export interface NodeRepository {
  readonly projectName: string;
  ensureSeed(): Promise<void>;
  listNodes(scope: MemoryScope | "all", level?: MemoryNodeLevel, limit?: number, offset?: number, includeExpired?: boolean, projectName?: string, category?: MemoryCategory): Promise<MemoryNode[]>;
  listProjects(scope: MemoryScope): Promise<string[]>;
  getNode(id: string): Promise<MemoryNode>;
  getNodeByPrefix(prefix: string): Promise<MemoryNode | null>;
  getNodeByLabel(scope: MemoryScope, label: string, includeExpired?: boolean): Promise<MemoryNode>;
  /** Batch getNode — queries each DB once (2 queries total, was N+1). Order not significant (dedupe by id). */
  getNodesByIds(ids: string[]): Promise<MemoryNode[]>;
  /** Batch getNodeByLabel across scopes — global preferred, then project; expiry-filtered, invalid labels skipped (caller falls back to a synthetic candidate). Input order, missing labels omitted. */
  getNodesByLabels(labels: string[]): Promise<MemoryNode[]>;
  createNode(node: CreateNodeInput): Promise<MemoryNode>;
  updateNode(id: string, updates: { [K in keyof Pick<MemoryNode, "content" | "summary" | "level" | "parentIds" | "importance" | "type" | "category" | "supertype" | "tags" | "source" | "metadata" | "embedding" | "embeddingSegments" | "sticky" | "ttlDays" | "confidence" | "verificationCount" | "usefulnessScore" | "timesHelpful">]?: MemoryNode[K] | undefined }): Promise<void>;
  deleteNode(id: string): Promise<void>;
  getFractalStats(scope: MemoryScope | "all", projectName?: string | undefined): Promise<FractalStats>;
  /** Batch edge-backed parent ids (v42 read path): childId → parent ids; ids without edges absent. */
  getParentsMany(ids: string[], scope: MemoryScope | "all"): Promise<Map<string, string[]>>;
  retrieveFractal(id: string, maxDepth?: number): Promise<FractalRetrievalResult>;
  verifyNode(id: string): Promise<MemoryNode>;
  calculateNodeConfidence(node: MemoryNode): number;
  /** Credit node ids in the per-node intent-usefulness vector (P2). Returns bumped count. */
  bumpIntentVector(nodeIds: string[], intent: string): Promise<number>;
  storeLinks(scope: MemoryScope, sourceId: string, content: string): Promise<void>;
  getLinkedNodes(scope: MemoryScope, sourceId: string): Promise<MemoryNode[]>;
  backfillLinks(scope: MemoryScope): Promise<void>;
  updateLinksForNewNode(scope: MemoryScope, label: string, nodeId: string): Promise<void>;
  createTemporalEdge(sourceNodeId: string, targetNodeId: string, edgeType: string, scope?: string, confidence?: number, metadata?: Record<string, unknown> | null): Promise<TemporalEdge>;
  getTemporalEdges(nodeId: string, direction?: "outgoing" | "incoming" | "both", edgeType?: string, scope?: MemoryScope): Promise<TemporalEdge[]>;
  expandWithTemporalContext(nodeIds: string[], maxHops?: number, edgeType?: string): Promise<string[]>;
}
