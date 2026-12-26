import { DbProvider } from "../../db/DbProvider";
import type { InjectionStore } from "../../../domain/ports/InjectionStore";
import {
  insertInjectionMetrics, getPendingInjections as getPendingInjectionRows,
  markInjectionProcessed as markProcessed,
  finalizeInjection as finalizeInjectionRow,
  insertInjectionFeedback, queryInjectionMetrics,
  queryInjectionFeedbackByStrategy, stampTaskOutcome as stampOutcomeRow,
  bumpInjectionVerdict,
  updateMemoryToolCall,
  insertIntentLine as insertIntentLineRow,
  getIntentLines as getIntentLineRows,
  countIntentLines as countIntentLineRows,
  hasIntentForMessage as hasIntentMessageRow,
  queryInjectedNodeIds as queryInjectedNodeIdsRow,
} from "../../../storage/injection-events";

export class SqliteInjectionStore implements InjectionStore {
  constructor(private provider: DbProvider) {}

  async logInjectionMetrics(
    sessionId: string,
    data: {
      injectedNodeCount: number;
      injectedTokens: number;
      injectionMode: string;
      queryText?: string;
      preRerankIds?: string[];
      postRerankIds?: string[];
      rerankScores?: number[];
      rerankStrategy?: string;
      rerankDurationMs?: number;
      stageTimings?: Record<string, number>;
      injectedNodeTypes?: Record<string, number>;
      activeTypeBoosts?: Record<string, number>;
      injectedContent?: Array<{ label: string; type: string; snippet: string }>;
    }
  ): Promise<void> {
    const db = await this.provider.getDb();
    await insertInjectionMetrics(db, sessionId, data);
  }

  async getPendingInjections(): Promise<Array<{ id: number; nodeId: string; scope: string; source: string; createdAt: string }>> {
    const db = await this.provider.getDb();
    return getPendingInjectionRows(db);
  }

  async markInjectionProcessed(id: number): Promise<void> {
    const db = await this.provider.getDb();
    markProcessed(db, id);
  }

  async recordMemoryToolCall(sessionId: string, toolName: string, _args?: Record<string, unknown>): Promise<void> {
    const db = await this.provider.getDb();
    await updateMemoryToolCall(db, sessionId, toolName);
  }

  async finalizeInjection(sessionId: string, effectivenessScore?: number, taskDescription?: string): Promise<void> {
    const db = await this.provider.getDb();
    await finalizeInjectionRow(db, sessionId, effectivenessScore, taskDescription);
  }

  async recordInjectionFeedback(
    sessionId: string,
    upvotes: number,
    downvotes: number,
    taskOutcome?: string,
    neededNodes?: string[]
  ): Promise<void> {
    const db = await this.provider.getDb();
    await insertInjectionFeedback(db, sessionId, upvotes, downvotes, taskOutcome, neededNodes);
  }

  async recordInjectionNodeVerdict(sessionId: string, nodeId: string, used: boolean): Promise<void> {
    const db = await this.provider.getDb();
    await bumpInjectionVerdict(db, sessionId, nodeId, used);
  }

  async getInjectionMetrics(limit = 100): Promise<Array<{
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
  }>> {
    const db = await this.provider.getDb();
    return queryInjectionMetrics(db, limit);
  }

  async getInjectionFeedbackByStrategy(): Promise<Array<{
    strategy: string; count: number; upvotes: number; downvotes: number;
    avgEffectiveness: number; successes: number; failures: number;
  }>> {
    const db = await this.provider.getDb();
    return queryInjectionFeedbackByStrategy(db);
  }

  async stampTaskOutcome(sessionId: string, outcome: "success" | "partial" | "failed"): Promise<number> {
    const db = await this.provider.getDb();
    return stampOutcomeRow(db, sessionId, outcome);
  }

  async injectNode(nodeId: string, scope: string): Promise<void> {
    const db = await this.provider.getDb();
    const exists = db.query("SELECT id FROM memory_nodes WHERE id = ?").get(nodeId);
    if (!exists) throw new Error("Node not found");
    db.run("INSERT INTO pending_injections (node_id, scope, source) VALUES (?, ?, 'management')", [nodeId, scope]);
  }

  async migrateFromProjectDb(): Promise<number> {
    return 0; // Handled by SqliteMemoryStore facade
  }

  async logIntentLine(
    sessionId: string,
    data: { turn: number; userMsgHash: string | null; rawText: string; source?: string; messageId?: string | null; partId?: string | null },
  ): Promise<void> {
    const db = await this.provider.getDb();
    await insertIntentLineRow(db, sessionId, data);
  }

  async getIntentLines(sessionId: string, limit = 200): Promise<Array<{
    id: string; sessionId: string; turn: number; timestamp: number;
    userMsgHash: string | null; rawText: string; source: string;
    messageId: string | null; partId: string | null;
  }>> {
    const db = await this.provider.getDb();
    return getIntentLineRows(db, sessionId, limit);
  }

  async countIntentLines(sessionId: string): Promise<number> {
    const db = await this.provider.getDb();
    return countIntentLineRows(db, sessionId);
  }

  async hasIntentForMessage(messageId: string, rawText?: string | undefined): Promise<boolean> {
    const db = await this.provider.getDb();
    return hasIntentMessageRow(db, messageId, rawText);
  }

  async getInjectionNodeIds(sessionId: string, limit = 20): Promise<string[]> {
    const db = await this.provider.getDb();
    return queryInjectedNodeIdsRow(db, sessionId, limit);
  }
}
