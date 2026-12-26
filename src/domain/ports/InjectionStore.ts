export interface InjectionStore {
  logInjectionMetrics(sessionId: string, data: {
    injectedNodeCount: number; injectedTokens: number; injectionMode: string;
    queryText?: string; preRerankIds?: string[]; postRerankIds?: string[];
    rerankScores?: number[]; rerankStrategy?: string; rerankDurationMs?: number;
    /** Per-stage latency in ms (e.g. {search, judge, rerank, gate, total}). */
    stageTimings?: Record<string, number>;
    injectedNodeTypes?: Record<string, number>;
    activeTypeBoosts?: Record<string, number>;
    injectedContent?: Array<{ label: string; type: string; snippet: string }>;
  }): Promise<void>;
  finalizeInjection(sessionId: string, effectivenessScore?: number, taskDescription?: string): Promise<void>;
  recordInjectionFeedback(sessionId: string, upvotes: number, downvotes: number, taskOutcome?: string, neededNodes?: string[]): Promise<void>;
  recordInjectionNodeVerdict(sessionId: string, nodeId: string, used: boolean): Promise<void>;
  getInjectionMetrics(limit?: number): Promise<Array<{
    sessionId: string; timestamp: number; injectedNodeCount: number;
    injectedTokens: number; injectionMode: string; queryText: string | null;
    preRerankIds: string[] | null; postRerankIds: string[] | null;
    rerankScores: number[] | null; rerankStrategy: string | null;
    rerankDurationMs: number | null;
    stageTimings: Record<string, number> | null;
    injectedNodeTypes: Record<string, number> | null;
    activeTypeBoosts: Record<string, number> | null;
    injectedContent: Array<{ label: string; type: string; snippet: string }> | null;
    toolCalls: number; effectivenessScore: number | null;
    injectionUpvotes: number; injectionDownvotes: number;
    taskOutcome: string | null;
  }>>;
  getInjectionFeedbackByStrategy(): Promise<Array<{
    strategy: string; count: number; upvotes: number; downvotes: number;
    avgEffectiveness: number; successes: number; failures: number;
  }>>;
  stampTaskOutcome(sessionId: string, outcome: "success" | "partial" | "failed"): Promise<number>;
  getPendingInjections(): Promise<Array<{ id: number; nodeId: string; scope: string; source: string; createdAt: string }>>;
  logIntentLine(sessionId: string, data: { turn: number; userMsgHash: string | null; rawText: string; source?: string; messageId?: string | null; partId?: string | null }): Promise<void>;
  getIntentLines(sessionId: string, limit?: number): Promise<Array<{
    id: string; sessionId: string; turn: number; timestamp: number;
    userMsgHash: string | null; rawText: string; source: string;
    messageId: string | null; partId: string | null;
  }>>;
  countIntentLines(sessionId: string): Promise<number>;
  hasIntentForMessage(messageId: string, rawText?: string | undefined): Promise<boolean>;
  getInjectionNodeIds(sessionId: string, limit?: number): Promise<string[]>;
  markInjectionProcessed(id: number): Promise<void>;
  migrateFromProjectDb(): Promise<number>;
  injectNode(nodeId: string, scope: string): Promise<void>;
}
