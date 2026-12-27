import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { memLog } from "../../logging";
import { DEFAULT_RRF_K } from "../../application/ranking/pipeline";

export interface MemConfig {
  maxInjectionTokens: number;
  coreInjectionTokens: number;
  cacheSize: number;
  cacheTTLHours: number;
  autoCompressThreshold: number;
  highContextThreshold: number;
  criticalContextThreshold: number;
  enableMiddleTermCapture: boolean;
  defaultTtlDays: number;
  adaptivePressure?: {
    enabled: boolean;
    warnThreshold: number;
    aggressiveThreshold: number;
    criticalThreshold: number;
  } | undefined;
  commandCompression?: {
    enabled: boolean;
    maxLines: number;
    excludeCommands: string[];
    alwaysFullOnFailure: boolean;
    fuzzyDedupEnabled: boolean;
    fuzzyDedupThreshold: number;
    fuzzyDedupMax: number;
    structuralShapeDetection: boolean;
    relevanceTrimmingEnabled: boolean;
    relevanceTrimmingThreshold: number;
    relevanceTrimmingMinKeep: number;
    relevanceTrimmingAlwaysKeepTop: number;
    deltaCompressionEnabled: boolean;
    deltaMaxCacheSize: number;
    deltaMinSimilarity: number;
    netWinMinTokens: number;
    verbatimBelowLines: number;
    benignThreshold: number;
    errorThreshold: number;
    keepMatches: number;
    keepNames: number;
    keepRows: number;
    essentialColumns: Record<string, string[]>;
    perTool?: Record<string, { maxTokens?: number; strategy?: "error-first" | "names" | "json-sample" | "generic"; errorThreshold?: number }>;
    ollamaExtraction?: {
      enabled: boolean;
      baseUrl: string;
      model: string;
      minOutputChars: number;
      timeoutMs: number;
      deferToIdle: boolean;
      keepAlive: string;
      maxQueueSize: number;
    } | undefined;
    squeezExtraction?: {
      enabled: boolean;
      baseUrl: string;
      model: string;
      minOutputChars: number;
      timeoutMs: number;
      deferToIdle: boolean;
    } | undefined;
  } | undefined;
  autoRetrieve?: {
    enabled: boolean;
    candidateCount: number;
    kRerank: number;
    maxInjectNodes: number;
    maxInjectPlaybooks: number;
    minQueryLength: number;
    injectionCooldownMs: number;
    minInjectionScore: number;
    llmJudgeEnabled: boolean;
    excludeTypes: string[];
  } | undefined;
  ollama?: {
    enabled: boolean;
    baseUrl: string;
    model: string;
    mode: "binary" | "score";
    strategy: "llm" | "cross-encoder";
  } | undefined;
  llmCompression?: {
    enabled: boolean;
    model?: string;
    maxSummaryTokens: number;
  } | undefined;
  embeddings?: {
    chunking: {
      enabled: boolean;
      maxSegments: number;
      includeStoredContext: boolean;
    };
  } | undefined;
  autoDistill?: {
    enabled: boolean;
    minLessons: number;
    useLlm: boolean;
  } | undefined;
  autoLessons?: {
    enabled: boolean;
    minFailures: number;
    useLlm: boolean;
  } | undefined;
  autoCapture?: {
    enabled: boolean;
    minEdits: number;
    useLlm: boolean;
    maxPerSession: number;
  } | undefined;
  predictiveRating?: {
    enabled: boolean;
    decayDays: number;
    confidenceThreshold: number;
    positiveBoost: number;
    negativePenalty: number;
  } | undefined;
  autoConsolidate?: {
    enabled: boolean;
    similarityThreshold: number;
    maxFactsPerCluster: number;
    minClusterSize: number;
  } | undefined;
  autoDiscover?: {
    enabled: boolean;
    minSequenceLength: number;
    minRepeatCount: number;
    maxInjectPlaybooks: number;
  } | undefined;
  journal?: {
    enabled: boolean;
    tags?: Array<{ name: string; description: string }>;
  } | undefined;
  management?: {
    enabled: boolean;
    port?: number | undefined;
    sveltePort?: number | undefined;
  } | undefined;
  sessionLog?: {
    enabled: boolean;
  } | undefined;
  reReadElimination?: {
    enabled: boolean;
    maxCacheSize: number;
  } | undefined;
  outputOffloading?: {
    enabled: boolean;
    thresholdChars: number;
  } | undefined;
  smallModel: Record<string, string>;
  graph?: {
    enabled: boolean;
    maxFiles: number;
    refreshEnabled: boolean;
    autoSkeletonizeMinLines: number;
    cacheEnabled: boolean;
  } | undefined;
  outputTokenControl?: {
    enabled: boolean;
    mode: "off" | "always-on" | "adaptive";
    strategy: "concise" | "sentence_limit" | "char_limit" | "bullet_only" | "custom";
    maxSentences: number;
    maxChars: number;
    customPrompt: string;
    warnThreshold: number;
    aggressiveThreshold: number;
    criticalThreshold: number;
    normalSentences: number;
    warnSentences: number;
    aggressiveSentences: number;
    criticalSentences: number;
    normalStrategy: string;
    warnStrategy: string;
    aggressiveStrategy: string;
    criticalStrategy: string;
    normalPrompt: string;
    warnPrompt: string;
    aggressivePrompt: string;
    criticalPrompt: string;
    excludePatterns: string[];
  } | undefined;
  toolDedup?: {
    enabled: boolean;
    maxCacheEntries: number;
    protectedTools: string[];
    turnProtectionTurns: number;
  } | undefined;
  loopGuard?: {
    enabled: boolean;
    threshold: number;
    maxNudges: number;
  } | undefined;
  errorPruning?: {
    enabled: boolean;
    turns: number;
    protectedTools: string[];
  } | undefined;
  autoInjection?: {
    enabled: boolean;
    injectOn: "first" | "always";
    maxResults: number;
    maxTokens: number;
    minScore: number;
  } | undefined;
  injectionVisibility?: {
    enabled: boolean;
    markers: boolean;
    digest: boolean;
  } | undefined;
  /** Subagent injection gate (2026-12-21): false (default) = no context
   * injections (seed rules, auto-retrieve, digest lines, …) in subagent
   * sessions; true = gate off, subagents get injections like any session. */
  subagentInjections: boolean;
  /** Agent names exempt from the subagent gate (both context injections and
   * tool strip) — for trusted worker subagents such as `qwen-memory` that
   * need the plugin's own tools (memory, project_hub) to do their job. */
  subagentExemptAgents: string[];
  ranking?: {
    featureWeights: {
      semantic: number;
      bm25: number;
      quality: number;
      confidence: number;
      usefulness: number;
      cost: number;
      intent: number;
    };
    gate: {
      minScore: number;
      deltaThreshold: number;
    };
    rerank: {
      mode: "keyword" | "cross-encoder" | "off";
      poolSize: number;
    };
    recency: {
      role: "tiebreak" | "off";
      halfLifeHours: number;
    };
    /** RRF fusion k (>0 = reciprocal-rank fusion; 0 = linear opt-out).
     * Default 60 (RRF won the 2026-12-26 A/B) — see DEFAULT_RRF_K.
     * Required in the ranking block: the schema defaults it. */
    rrfK: number;
  } | undefined;
  contextCompression?: {
    enabled: boolean;
    permission: string;
    maxHistoryNodesPerSession: number;
    historyTtlDays: number;
    nudgePressureThreshold: number;
    notificationMode: "off" | "chat" | "toast";
    /** Bug 7 (2026-12-17): default pause for digest archive flag lines —
     * sessions start paused when true; archivecontext(resume:true) re-enables
     * per session. The pressure dashboard stays either way. */
    archivingPaused: boolean;
    autoArchive: {
      enabled: boolean;
      minTokens: number;
      keepRecent: number;
      maxPerRun: number;
    };
  } | undefined;
  dreamRsi?: {
    enabled: boolean;
    replayQueries: number;
    sweepThreshold: number;
    switchMargin: number;
    applyToInjection: boolean;
    explorationRate: number;
    shrinkageN0: number;
    holdoutSplit: boolean;
  } | undefined;
  logLevel: "debug" | "info" | "warn" | "error";
}

const AutoRetrieveSchema = z.object({
  enabled: z.boolean().default(false),
  candidateCount: z.number().positive().int().default(30),
  kRerank: z.number().positive().int().default(20),
  maxInjectNodes: z.number().positive().int().default(5),
  maxInjectPlaybooks: z.number().positive().int().default(3),
  minQueryLength: z.number().int().default(10),
  injectionCooldownMs: z.number().int().default(30000),
  minInjectionScore: z.number().min(0).max(1).default(0.05),
  llmJudgeEnabled: z.boolean().default(true),
  excludeTypes: z.array(z.string()).default(["research"]),
});

const OllamaSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().default("http://localhost:11434"),
  model: z.string().default("qwen2.5-coder:latest"),
  mode: z.enum(["binary", "score"]).default("binary"),
  strategy: z.enum(["llm", "cross-encoder"]).default("llm"),
});

const LlmCompressionSchema = z.object({
  enabled: z.boolean().default(false),
  model: z.string().optional(),
  maxSummaryTokens: z.number().positive().int().default(500),
});

const EmbeddingsSchema = z.object({
  chunking: z.object({
    enabled: z.boolean().default(true),
    maxSegments: z.number().positive().int().default(8),
    includeStoredContext: z.boolean().default(true),
  }).default({ enabled: true, maxSegments: 8, includeStoredContext: true }),
});

const AutoDistillSchema = z.object({
  enabled: z.boolean().default(false),
  minLessons: z.number().positive().int().default(3),
  useLlm: z.boolean().default(false),
});

const AutoLessonsSchema = z.object({
  enabled: z.boolean().default(true),
  minFailures: z.number().positive().int().default(2),
  useLlm: z.boolean().default(false),
});

const AutoCaptureSchema = z.object({
  enabled: z.boolean().default(true),
  minEdits: z.number().positive().int().default(1),
  useLlm: z.boolean().default(false),
  maxPerSession: z.number().positive().int().default(3),
});

const AutoDiscoverSchema = z.object({
  enabled: z.boolean().default(false),
  minSequenceLength: z.number().positive().int().default(3),
  minRepeatCount: z.number().positive().int().default(2),
  maxInjectPlaybooks: z.number().positive().int().default(3),
});

const AutoConsolidateSchema = z.object({
  enabled: z.boolean().default(false),
  similarityThreshold: z.number().min(0).max(1).default(0.3),
  maxFactsPerCluster: z.number().positive().int().default(5),
  minClusterSize: z.number().positive().int().default(2),
});

const PredictiveRatingSchema = z.object({
  enabled: z.boolean().default(false),
  decayDays: z.number().positive().default(30),
  confidenceThreshold: z.number().min(0).max(1).default(0.3),
  positiveBoost: z.number().min(0).max(1).default(0.1),
  negativePenalty: z.number().min(0).max(1).default(0.05),
});

const JournalTagSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
});

const JournalSchema = z.object({
  enabled: z.boolean().default(false),
  tags: z.array(JournalTagSchema).optional(),
});

const ManagementSchema = z.object({
  enabled: z.boolean().default(true),
  port: z.number().positive().int().optional(),
  sveltePort: z.number().positive().int().optional(),
});

const OllamaExtractionSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().default("http://localhost:11434"),
  model: z.string().default("llama3.2:latest"),
  minOutputChars: z.number().positive().int().default(2000),
  timeoutMs: z.number().positive().int().default(10000),
  deferToIdle: z.boolean().default(true),
  keepAlive: z.string().default("30m"),
  maxQueueSize: z.number().positive().int().default(20),
});

const SqueezExtractionSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().default("http://localhost:8000"),
  model: z.string().default("KRLabsOrg/squeez-2b"),
  minOutputChars: z.number().positive().int().default(2000),
  timeoutMs: z.number().positive().int().default(5000),
  deferToIdle: z.boolean().default(true),
});

const CommandCompressionSchema = z.object({
  enabled: z.boolean().default(true),
  maxLines: z.number().positive().int().default(50),
  excludeCommands: z.array(z.string()).default([]),
  alwaysFullOnFailure: z.boolean().default(true),
  fuzzyDedupEnabled: z.boolean().default(true),
  fuzzyDedupThreshold: z.number().min(0).max(1).default(0.85),
  fuzzyDedupMax: z.number().positive().int().default(50),
  structuralShapeDetection: z.boolean().default(true),
  relevanceTrimmingEnabled: z.boolean().default(false),
  relevanceTrimmingThreshold: z.number().min(0).max(1).default(0.15),
  relevanceTrimmingMinKeep: z.number().positive().int().default(5),
  relevanceTrimmingAlwaysKeepTop: z.number().int().min(0).default(3),
  deltaCompressionEnabled: z.boolean().default(true),
  deltaMaxCacheSize: z.number().positive().int().default(50),
  deltaMinSimilarity: z.number().min(0).max(1).default(0.5),
  netWinMinTokens: z.number().int().min(0).default(24),
  verbatimBelowLines: z.number().positive().int().default(40),
  benignThreshold: z.number().positive().int().default(1000),
  errorThreshold: z.number().positive().int().default(500),
  keepMatches: z.number().positive().int().default(15),
  keepNames: z.number().positive().int().default(50),
  keepRows: z.number().positive().int().default(20),
  essentialColumns: z.record(z.string(), z.array(z.string())).default({}),
  perTool: z.record(z.string(), z.object({ maxTokens: z.number().positive().int().optional(), strategy: z.enum(["error-first", "names", "json-sample", "generic"]).optional(), errorThreshold: z.number().positive().int().optional() })).optional(),
  ollamaExtraction: OllamaExtractionSchema.optional(),
  squeezExtraction: SqueezExtractionSchema.optional(),
});

const SessionLogSchema = z.object({
  enabled: z.boolean().default(false),
});

const AdaptivePressureSchema = z.object({
  enabled: z.boolean().default(false),
  warnThreshold: z.number().min(0).max(1).default(0.7),
  aggressiveThreshold: z.number().min(0).max(1).default(0.85),
  criticalThreshold: z.number().min(0).max(1).default(0.95),
});

const ReReadEliminationSchema = z.object({
  enabled: z.boolean().default(true),
  maxCacheSize: z.number().positive().int().default(100),
});

const OutputOffloadingSchema = z.object({
  enabled: z.boolean().default(true),
  thresholdChars: z.number().positive().int().default(8000),
});

const OutputTokenControlSchema = z.object({
  enabled: z.boolean().default(false),
  mode: z.enum(["off", "always-on", "adaptive"]).default("adaptive"),
  strategy: z.enum(["concise", "sentence_limit", "char_limit", "bullet_only", "custom"]).default("concise"),
  maxSentences: z.number().int().min(1).default(5),
  maxChars: z.number().int().min(0).default(0),
  customPrompt: z.string().default(""),
  warnThreshold: z.number().min(0).max(1).default(0.7),
  aggressiveThreshold: z.number().min(0).max(1).default(0.85),
  criticalThreshold: z.number().min(0).max(1).default(0.95),
  normalSentences: z.number().int().min(1).default(5),
  warnSentences: z.number().int().min(1).default(3),
  aggressiveSentences: z.number().int().min(1).default(1),
  criticalSentences: z.number().int().min(1).default(1),
  normalStrategy: z.string().default("concise"),
  warnStrategy: z.string().default("sentence_limit"),
  aggressiveStrategy: z.string().default("sentence_limit"),
  criticalStrategy: z.string().default("char_limit"),
  normalPrompt: z.string().default(""),
  warnPrompt: z.string().default(""),
  aggressivePrompt: z.string().default(""),
  criticalPrompt: z.string().default(""),
  excludePatterns: z.array(z.string()).default([]),
});

const DEFAULT_CONFIG: MemConfig = {
  maxInjectionTokens: 8000,
  coreInjectionTokens: 2000,
  cacheSize: 8,
  cacheTTLHours: 2,
  autoCompressThreshold: 0.7,
  highContextThreshold: 0.6,
  criticalContextThreshold: 0.8,
  enableMiddleTermCapture: true,
  defaultTtlDays: 0,
  logLevel: "info",
  autoRetrieve: {
    enabled: false,
    candidateCount: 30,
    kRerank: 20,
    maxInjectNodes: 5,
    maxInjectPlaybooks: 3,
    minQueryLength: 10,
    injectionCooldownMs: 30000,
    minInjectionScore: 0.05,
    llmJudgeEnabled: true,
    excludeTypes: ["research"],
  },
  ollama: {
    enabled: false,
    baseUrl: "http://localhost:11434",
    model: "qwen2.5-coder:latest",
    mode: "binary",
    strategy: "llm",
  },
  llmCompression: {
    enabled: false,
    maxSummaryTokens: 500,
  },
  embeddings: {
    chunking: {
      enabled: true,
      maxSegments: 8,
      includeStoredContext: true,
    },
  },
  autoDistill: {
    enabled: false,
    minLessons: 3,
    useLlm: false,
  },
  autoLessons: {
    enabled: true,
    minFailures: 2,
    useLlm: false,
  },
  autoCapture: {
    enabled: true,
    minEdits: 1,
    useLlm: false,
    maxPerSession: 3,
  },
  predictiveRating: {
    enabled: false,
    decayDays: 30,
    confidenceThreshold: 0.3,
    positiveBoost: 0.1,
    negativePenalty: 0.05,
  },
  autoDiscover: {
    enabled: false,
    minSequenceLength: 3,
    minRepeatCount: 2,
    maxInjectPlaybooks: 3,
  },
  autoConsolidate: {
    enabled: false,
    similarityThreshold: 0.3,
    maxFactsPerCluster: 5,
    minClusterSize: 2,
  },
  journal: {
    enabled: false,
  },
  management: {
    enabled: true,
  },
  sessionLog: {
    enabled: false,
  },
  adaptivePressure: {
    enabled: false,
    warnThreshold: 0.7,
    aggressiveThreshold: 0.85,
    criticalThreshold: 0.95,
  },
  reReadElimination: {
    enabled: true,
    maxCacheSize: 100,
  },
  outputOffloading: {
    enabled: true,
    thresholdChars: 8000,
  },
  outputTokenControl: {
    enabled: false,
    mode: "adaptive",
    strategy: "concise",
    maxSentences: 5,
    maxChars: 0,
    customPrompt: "",
    warnThreshold: 0.7,
    aggressiveThreshold: 0.85,
    criticalThreshold: 0.95,
    normalSentences: 5,
    warnSentences: 3,
    aggressiveSentences: 1,
    criticalSentences: 1,
    normalStrategy: "concise",
    warnStrategy: "sentence_limit",
    aggressiveStrategy: "sentence_limit",
    criticalStrategy: "char_limit",
    normalPrompt: "",
    warnPrompt: "",
    aggressivePrompt: "",
    criticalPrompt: "",
    excludePatterns: [],
  },
  commandCompression: {
    enabled: true,
    maxLines: 50,
    excludeCommands: ["curl", "wget"],
    alwaysFullOnFailure: true,
    fuzzyDedupEnabled: true,
    fuzzyDedupThreshold: 0.85,
    fuzzyDedupMax: 50,
    structuralShapeDetection: true,
    relevanceTrimmingEnabled: false,
    relevanceTrimmingThreshold: 0.15,
    relevanceTrimmingMinKeep: 5,
    relevanceTrimmingAlwaysKeepTop: 3,
    deltaCompressionEnabled: true,
    deltaMaxCacheSize: 50,
    deltaMinSimilarity: 0.5,
    netWinMinTokens: 24,
    verbatimBelowLines: 40,
    benignThreshold: 1000,
    errorThreshold: 500,
    keepMatches: 15,
    keepNames: 50,
    keepRows: 20,
    essentialColumns: {},
    squeezExtraction: {
      enabled: false,
      baseUrl: "http://localhost:8000",
      model: "KRLabsOrg/squeez-2b",
      minOutputChars: 2000,
      timeoutMs: 5000,
      deferToIdle: true,
    },
  },
  toolDedup: {
    enabled: false,
    maxCacheEntries: 500,
    protectedTools: ["edit", "write", "task", "skill", "todowrite", "replace"],
    turnProtectionTurns: 3,
  },
  loopGuard: {
    enabled: true,
    threshold: 3,
    maxNudges: 1,
  },
  errorPruning: {
    enabled: false,
    turns: 4,
    protectedTools: ["edit", "write", "task"],
  },
  autoInjection: {
    enabled: false,
    injectOn: "first",
    maxResults: 3,
    maxTokens: 2000,
    minScore: 0.5,
  },
  graph: {
    enabled: true,
    maxFiles: 5000,
    refreshEnabled: true,
    autoSkeletonizeMinLines: 300,
    cacheEnabled: true,
  },
  injectionVisibility: {
    enabled: true,
    markers: true,
    digest: true,
  },
  subagentInjections: false,
  subagentExemptAgents: [],
  ranking: {
    featureWeights: {
      semantic: 0.45,
      bm25: 0.22,
      quality: 0.13,
      confidence: 0.05,
      usefulness: 0.05,
      cost: 0.1,
      intent: 0,
    },
    gate: {
      minScore: 0.3,
      deltaThreshold: 0.15,
    },
    rerank: {
      mode: "keyword",
      poolSize: 20,
    },
    recency: {
      role: "tiebreak",
      halfLifeHours: 24,
    },
    rrfK: DEFAULT_RRF_K,
  },
  contextCompression: {
    enabled: true,
    permission: "compress",
    maxHistoryNodesPerSession: 30,
    historyTtlDays: 7,
    nudgePressureThreshold: 0.6,
    notificationMode: "chat",
    archivingPaused: false,
    autoArchive: {
      enabled: true,
      minTokens: 5000,
      keepRecent: 6,
      maxPerRun: 3,
    },
  },
  smallModel: {},
};

const AutoInjectionSchema = z.object({
  enabled: z.boolean().default(false),
  injectOn: z.enum(["first", "always"]).default("first"),
  maxResults: z.number().positive().int().default(3),
  maxTokens: z.number().positive().int().default(2000),
  minScore: z.number().min(0).max(1).default(0.5),
});

const ToolDedupSchema = z.object({
  enabled: z.boolean().default(false),
  maxCacheEntries: z.number().positive().int().default(500),
  protectedTools: z.array(z.string()).default(["edit", "write", "task", "skill", "todowrite", "replace"]),
  turnProtectionTurns: z.number().int().min(0).default(3),
});

const LoopGuardSchema = z.object({
  enabled: z.boolean().default(true),
  threshold: z.number().positive().int().default(3),
  maxNudges: z.number().positive().int().default(1),
});

const ErrorPruningSchema = z.object({
  enabled: z.boolean().default(false),
  turns: z.number().int().min(1).default(4),
  protectedTools: z.array(z.string()).default(["edit", "write", "task"]),
});

const GraphSchema = z.object({
  enabled: z.boolean().default(true),
  maxFiles: z.number().positive().int().default(5000),
  refreshEnabled: z.boolean().default(true),
  autoSkeletonizeMinLines: z.number().int().min(0).default(300),
  cacheEnabled: z.boolean().default(true),
});

const InjectionVisibilitySchema = z.object({
  enabled: z.boolean().default(true),
  markers: z.boolean().default(true),
  digest: z.boolean().default(true),
});

const RankingSchema = z.object({
  featureWeights: z.object({
    semantic: z.number().min(0).max(1).default(0.45),
    bm25: z.number().min(0).max(1).default(0.22),
    quality: z.number().min(0).max(1).default(0.13),
    confidence: z.number().min(0).max(1).default(0.05),
    usefulness: z.number().min(0).max(1).default(0.05),
    cost: z.number().min(0).max(1).default(0.1),
    intent: z.number().min(0).max(1).default(0),
  }).default({ semantic: 0.45, bm25: 0.22, quality: 0.13, confidence: 0.05, usefulness: 0.05, cost: 0.1, intent: 0 }),
  gate: z.object({
    minScore: z.number().min(0).max(1).default(0.3),
    deltaThreshold: z.number().min(0).max(1).default(0.15),
  }).default({ minScore: 0.3, deltaThreshold: 0.15 }),
  rerank: z.object({
    mode: z.enum(["keyword", "cross-encoder", "off"]).default("keyword"),
    poolSize: z.number().positive().int().default(20),
  }).default({ mode: "keyword", poolSize: 20 }),
  recency: z.object({
    role: z.enum(["tiebreak", "off"]).default("tiebreak"),
    halfLifeHours: z.number().positive().default(24),
  }).default({ role: "tiebreak", halfLifeHours: 24 }),
  /** RRF fusion k (RRF-vs-weighted A/B): when > 0, candidates are fused by
   * reciprocal rank of semantic + BM25 (rankByRRF) instead of the
   * feature-weighted linear model. Default 60 — RRF won the 2026-12-26 A/B
   * (every metric, both benchmark suites); 0 = explicit linear opt-out. */
  rrfK: z.number().int().min(0).max(1000).default(DEFAULT_RRF_K),
});

const SmallModelSchema = z.record(z.string(), z.string()).default({});

const ContextCompressionSchema = z.object({
  enabled: z.boolean().default(true),
  permission: z.string().default("compress"),
  maxHistoryNodesPerSession: z.number().positive().int().default(30),
  // Archive lifetime: 7d since the 2026-12-26 write-only audit (organic model
  // fetches of contexthistory nodes ≈ 0; the connection dies at compaction).
  historyTtlDays: z.number().positive().int().default(7),
  nudgePressureThreshold: z.number().min(0).max(1).default(0.6),
  notificationMode: z.enum(["off", "chat", "toast"]).default("chat"),
  // Bug 7 (2026-12-17): global default pause for the digest's archive flag
  // lines ("Stop archiving!" had no channel). Per-session pause/resume via
  // archivecontext(args) overrides; the dashboard line is never suppressed.
  archivingPaused: z.boolean().default(false),
  // P1 policy auto-archive (archive-noise reduction): deterministic round-end
  // archiving — old + big + non-protected messages, biggest-first, capped.
  autoArchive: z.object({
    enabled: z.boolean().default(true),
    minTokens: z.number().int().min(0).default(5000),
    keepRecent: z.number().int().min(1).default(6),
    maxPerRun: z.number().int().min(1).default(3),
  }).default({ enabled: true, minTokens: 5000, keepRecent: 6, maxPerRun: 3 }),
});

export const DreamRsiSchema = z.object({
  enabled: z.boolean().default(true),
  replayQueries: z.number().positive().int().default(200),
  sweepThreshold: z.number().min(0).max(1).default(0.3),
  switchMargin: z.number().min(0).max(1).default(0.05),
  applyToInjection: z.boolean().default(true),
  explorationRate: z.number().min(0).max(1).default(0.2),
  /** Shrinkage pseudo-count n0 (HarnessKG Eq. 3) for strategy score means —
   * pulls low-sample means toward the population mean so 1-vote flukes can't
   * dethrone proven strategies. 0 disables. */
  shrinkageN0: z.number().min(0).default(8),
  /** F0/Vsel leakage split (HarnessKG): fold session replay queries into
   * F0 (rank/search guidance) and Vsel (held-out final selection + reported
   * score) so the persisted winner score isn't a max over the ranking data.
   * False restores the pre-split rank-and-report-on-everything behavior. */
  holdoutSplit: z.boolean().default(true),
});

export const MemConfigSchema = z.object({
  maxInjectionTokens: z.number().positive().int().default(8000),
  coreInjectionTokens: z.number().positive().int().default(2000),
  cacheSize: z.number().positive().int().default(8),
  cacheTTLHours: z.number().positive().default(2),
  autoCompressThreshold: z.number().min(0).max(1).default(0.7),
  highContextThreshold: z.number().min(0).max(1).default(0.6),
  criticalContextThreshold: z.number().min(0).max(1).default(0.8),
  enableMiddleTermCapture: z.boolean().default(true),
  defaultTtlDays: z.number().int().min(0).default(0),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  autoRetrieve: AutoRetrieveSchema.optional(),
  ollama: OllamaSchema.optional(),
  llmCompression: LlmCompressionSchema.optional(),
  embeddings: EmbeddingsSchema.optional(),
  autoDistill: AutoDistillSchema.optional(),
  autoLessons: AutoLessonsSchema.optional(),
  autoCapture: AutoCaptureSchema.optional(),
  predictiveRating: PredictiveRatingSchema.optional(),
  autoDiscover: AutoDiscoverSchema.optional(),
  autoConsolidate: AutoConsolidateSchema.optional(),
  journal: JournalSchema.optional(),
  management: ManagementSchema.optional(),
  sessionLog: SessionLogSchema.optional(),
  adaptivePressure: AdaptivePressureSchema.optional(),
  reReadElimination: ReReadEliminationSchema.optional(),
  outputOffloading: OutputOffloadingSchema.optional(),
  outputTokenControl: OutputTokenControlSchema.optional(),
  smallModel: SmallModelSchema,
  graph: GraphSchema.optional(),
  commandCompression: CommandCompressionSchema.optional(),
  toolDedup: ToolDedupSchema.optional(),
  loopGuard: LoopGuardSchema.optional(),
  errorPruning: ErrorPruningSchema.optional(),
  autoInjection: AutoInjectionSchema.optional(),
  injectionVisibility: InjectionVisibilitySchema.optional(),
  subagentInjections: z.boolean().default(false),
  subagentExemptAgents: z.array(z.string()).default([]),
  ranking: RankingSchema.optional(),
  contextCompression: ContextCompressionSchema.optional(),
  dreamRsi: DreamRsiSchema.optional(),
}).default(DEFAULT_CONFIG);

export async function loadMemConfig(_projectRoot: string): Promise<MemConfig> {
  const configPath = path.join(os.homedir(), ".config", "opencode", "opencode-mem.json");

  try {
    const raw = await fs.promises.readFile(configPath, "utf-8");
    const parsed = MemConfigSchema.parse(JSON.parse(raw)) as MemConfig;
    // Optional sub-schemas parse absent keys as `undefined` (`.optional()`), so
    // the DEFAULT_CONFIG fallback only applies when the whole parse fails.
    // Shallow-merge over DEFAULT_CONFIG so absent keys get their defaults while
    // present keys keep their parsed (field-level defaulted) values.
    // Deep-merge commandCompression so new defaults (e.g. squeezExtraction) survive
    // when user's file has commandCompression without that key (load would otherwise clobber).
    const merged: MemConfig = { ...DEFAULT_CONFIG, ...parsed } as MemConfig;
    if (DEFAULT_CONFIG.commandCompression && parsed.commandCompression) {
      merged.commandCompression = {
        ...DEFAULT_CONFIG.commandCompression,
        ...parsed.commandCompression,
        // preserve nested defaults if missing
        ...(DEFAULT_CONFIG.commandCompression.squeezExtraction && !parsed.commandCompression.squeezExtraction
          ? { squeezExtraction: DEFAULT_CONFIG.commandCompression.squeezExtraction }
          : {}),
      };
    } else if (DEFAULT_CONFIG.commandCompression && !parsed.commandCompression) {
      merged.commandCompression = DEFAULT_CONFIG.commandCompression;
    }
    return merged;
  } catch (err) {
    memLog("warn", "config", "Failed to load config, using defaults", { error: String(err), configPath });
    return DEFAULT_CONFIG;
  }
}
