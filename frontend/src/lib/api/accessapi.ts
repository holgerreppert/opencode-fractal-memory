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
export const api = {
	health: () => fetchJson<{ ok: boolean }>(`/api/system/health`),
	scopes: () => fetchJson<Array<{ scope: string; projectName: string | null }>>(`/api/scopes`),
	listNodes: (params: Record<string, string> = { scope: 'all', limit: '200' }) => {
		const qs = new URLSearchParams(params).toString();
		return fetchJson<{ nodes: unknown[] }>(`/api/nodes${qs ? `?${qs}` : ''}`);
	},
	getNode: (id: string) => fetchJson<{ node: unknown }>(`/api/nodes/${encodeURIComponent(id)}`),
	search: (q: string, scope = 'project', mode: string = 'hybrid') =>
		fetchJson<unknown[]>(`/api/search?q=${encodeURIComponent(q)}&scope=${scope}&mode=${mode}`),
	graph: (query: string) => fetchJson<{ nodes: any[]; edges: any[] }>(`/api/graph/export`),
	graphInfo: (project?: string) =>
		fetchJson<Record<string, any>>(`/api/graph${project ? `?project=${encodeURIComponent(project)}` : ''}`),
	graphRelations: (params: Record<string, string>) =>
		fetchJson<unknown>(`/api/graph/relations?${new URLSearchParams(params).toString()}`),
	graphBuild: (project?: string) =>
		fetchJson<Record<string, any>>(`/api/graph/build${project ? `?project=${encodeURIComponent(project)}` : ''}`, { method: 'POST' }),
	telemetry: () => fetchJson<{ metrics: unknown }>(`/api/telemetry`),
	config: () => fetchJson<Record<string, any>>(`/api/config`),
	configSave: (data: Record<string, any>) => fetchJson<{ success: boolean }>(`/api/config`, { method: 'PUT', body: JSON.stringify(data) }),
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
