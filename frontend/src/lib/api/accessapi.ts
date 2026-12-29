import { logApi } from './logger';

const BASE = '';

type FetchOpts = RequestInit & { timeoutMs?: number };

export async function fetchJson<T>(path: string, opts: FetchOpts = {}): Promise<T> {
  const t0 = Date.now();
  const res = await fetch(`${BASE}${path}`, { headers: { 'Content-Type': 'application/json' }, ...opts });
  logApi(opts.method ?? 'GET', path, res.status, Date.now() - t0);
  if (!res.ok) throw new Error(`${path} ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

// Backend /api/* kept backward compatible — frontend routes are fresh (see memory plan 7123613f)
// Add wrappers as needed; keep centralized — no direct fetch in Svelte components per fact:svelte-stack
/** Node shape of the code-graph export (/api/graph/export). */
export type GraphNodeData = {
  id: string;
  label?: string | null;
  type?: string | null;
  kind?: string | null;
  file?: string | null;
  line?: number | null;
  community?: string | number | null;
  name?: string | null;
};
/** Edge shape of the code-graph export. */
export type GraphEdgeData = {
  source: string;
  target: string;
  relation?: string | null;
  type?: string | null;
  confidence?: string | null;
};
/** Response of GET /api/graph (graph info panel). */
export type GraphInfo = {
  built: boolean;
  message?: string;
  projectName?: string;
  stats?: { files: number; symbols: number; edges: number; communities: number };
  godNodes?: Array<{ label: string; degree: number; file?: string; line?: number }>;
};
/** Response of POST /api/graph/build. */
export type GraphBuildResult = {
  success: boolean;
  error?: string;
  stats?: { files: number; symbols: number; edges: number; communities: number };
  godNodes?: Array<{ label: string; degree: number; file?: string; line?: number }>;
  report?: string;
};
/**
 * /api/telemetry payload — TelemetryChart reads `days`/`compressions`.
 * Both are optional: the current backend serves the context-dashboard shape
 * (memory/compression/injections/…) and may omit them entirely, in which case
 * the chart renders its empty state.
 */
export type TelemetryPayload = {
  days?: Array<{ totalInputTokens?: number; totalOutputTokens?: number }>;
  compressions?: Array<{ strategy?: string; savings_ratio?: number }>;
};
/**
 * /api/config payload (opencode-mem.json). Sections that the settings template
 * binds are required (the page defensively fills missing ones on load); leaf
 * fields are optional because the backend may omit them. Sections present in
 * the file but not bound in the UI are optional records.
 */
export type SettingsConfig = {
  defaultTtlDays?: number;
  logLevel?: string;
  cacheSize?: number;
  cacheTTLHours?: number;
  maxInjectionTokens?: number;
  coreInjectionTokens?: number;
  autoCompressThreshold?: number;
  highContextThreshold?: number;
  criticalContextThreshold?: number;
  enableMiddleTermCapture?: boolean;
  adaptivePressure: { enabled?: boolean; warnThreshold?: number; aggressiveThreshold?: number; criticalThreshold?: number };
  autoRetrieve: { enabled?: boolean; candidateCount?: number; maxInjectNodes?: number; maxInjectPlaybooks?: number; minQueryLength?: number; injectionCooldownMs?: number; minInjectionScore?: number; llmJudgeEnabled?: boolean; excludeTypes?: string[] };
  autoInjection: { enabled?: boolean; injectOn?: string; maxResults?: number; maxTokens?: number };
  autoLessons: { enabled?: boolean; minFailures?: number; useLlm?: boolean };
  autoCapture: { enabled?: boolean; minEdits?: number; maxPerSession?: number };
  ollama: { enabled?: boolean; model?: string; baseUrl?: string; mode?: string; strategy?: string };
  llmCompression: { enabled?: boolean; maxSummaryTokens?: number };
  embeddings: { chunking: { enabled?: boolean; maxSegments?: number } };
  commandCompression: { enabled?: boolean; maxLines?: number; netWinMinTokens?: number; verbatimBelowLines?: number; benignThreshold?: number; errorThreshold?: number; fuzzyDedupEnabled?: boolean; deltaCompressionEnabled?: boolean; structuralShapeDetection?: boolean };
  graph: { enabled?: boolean; maxFiles?: number; autoSkeletonizeMinLines?: number };
  ranking: {
    featureWeights: { semantic?: number; bm25?: number; quality?: number };
    gate: { minScore?: number };
    rerank: { mode?: string };
    recency: { halfLifeHours?: number };
  };
  injectionVisibility: { enabled?: boolean };
  contextCompression: { enabled?: boolean; maxHistoryNodesPerSession?: number; nudgePressureThreshold?: number };
  outputTokenControl: { enabled?: boolean; mode?: string; maxSentences?: number };
  reReadElimination: { enabled?: boolean };
  outputOffloading: { thresholdChars?: number };
  toolDedup: { enabled?: boolean };
  journal: { enabled?: boolean };
  management: { enabled?: boolean; port?: number };
  sessionLog: { enabled?: boolean };
  autoDiscover: { enabled?: boolean };
  autoConsolidate: { enabled?: boolean };
  predictiveRating: { enabled?: boolean };
  /** present in opencode-mem.json but not bound in the settings UI */
  autoDistill?: Record<string, unknown>;
  errorPruning?: Record<string, unknown>;
  smallModel?: Record<string, unknown>;
};

export const api = {
	health: () => fetchJson<{ ok: boolean }>(`/api/system/health`),
	scopes: () => fetchJson<Array<{ scope: string; projectName: string | null }>>(`/api/scopes`),
	listNodes: (params: Record<string, string> = { scope: 'all', limit: '200' }) => {
		const qs = new URLSearchParams(params).toString();
		return fetchJson<unknown[]>(`/api/nodes${qs ? `?${qs}` : ''}`);
	},
	getNode: (id: string) => fetchJson<{ node: unknown }>(`/api/nodes/${encodeURIComponent(id)}`),
	search: (q: string, scope = 'project', mode: string = 'hybrid') =>
		fetchJson<unknown[]>(`/api/search?q=${encodeURIComponent(q)}&scope=${scope}&mode=${mode}`),
	graph: (query: string) =>
		fetchJson<{ nodes: GraphNodeData[]; edges: GraphEdgeData[]; error?: string }>(`/api/graph/export`),
	graphInfo: (project?: string) =>
		fetchJson<GraphInfo>(`/api/graph${project ? `?project=${encodeURIComponent(project)}` : ''}`),
	graphRelations: (params: Record<string, string>) =>
		fetchJson<unknown>(`/api/graph/relations?${new URLSearchParams(params).toString()}`),
	graphBuild: (project?: string) =>
		fetchJson<GraphBuildResult>(`/api/graph/build${project ? `?project=${encodeURIComponent(project)}` : ''}`, { method: 'POST' }),
	telemetry: () => fetchJson<TelemetryPayload>(`/api/telemetry`),
	config: () => fetchJson<SettingsConfig>(`/api/config`),
	configSave: (data: SettingsConfig) => fetchJson<{ success: boolean }>(`/api/config`, { method: 'PUT', body: JSON.stringify(data) }),
	dreamRsi: () => fetchJson<{
		activeStrategy: { strategyId: string; score: number; scoreHistory: number[]; queriesReplayed: number; sessionsReplayed: number; updatedAt: number } | null;
		history: {
			switches: Array<{ timestamp: number; from: string; to: string; scoreBefore?: number; scoreAfter: number }>;
			trends: Array<{ timestamp: number; strategyId: string; score: number; queriesReplayed: number; sessionsReplayed: number }>;
			adaptations: Array<{ timestamp: number; field: string; oldValue: number; newValue: number; reason: string }>;
			runs: Array<{
				timestamp: number;
				kind: 'replay' | 'sweep';
				outcome?: 'completed' | 'converged' | 'reverted';
				bestStrategyId?: string;
				score?: number;
				previousScore?: number;
				revision?: number;
				queriesReplayed?: number;
				sessionsReplayed?: number;
				strategies?: Array<{ strategyId: string; strategyLabel: string; avgScore: number; qualityScore: number; costPenalty: number; parallelismBonus: number; queriesTested: number; totalOverlap: number }>;
				promoted?: number;
				demoted?: number;
				superseded?: number;
			}>;
		};
		injectionStats: Array<{ strategy: string; count: number; upvotes: number; downvotes: number; avgEffectiveness: number; successes: number; failures: number }>;
		config: { enabled: boolean; replayQueries: number; sweepThreshold: number; switchMargin: number; applyToInjection: boolean; explorationRate: number };
	}>(`/api/dream-rsi`),
	// Skill management
	skills: () => fetchJson<unknown[]>(`/api/skills`),
	skillSearch: (q: string) => fetchJson<unknown[]>(`/api/skills/search?q=${encodeURIComponent(q)}`),
	skillCreate: (data: { label: string; content: string; summary?: string; keywords?: string; importance?: number }) =>
		fetchJson<{ success: boolean; node: unknown }>(`/api/skills`, { method: 'POST', body: JSON.stringify(data) }),
	skillUpdate: (id: string, data: Record<string, unknown>) =>
		fetchJson<{ success: boolean }>(`/api/skills/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
	skillDelete: (id: string) =>
		fetchJson<{ success: boolean }>(`/api/skills/${encodeURIComponent(id)}`, { method: 'DELETE' }),
} as const;
