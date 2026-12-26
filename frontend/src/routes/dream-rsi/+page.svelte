<script lang="ts">
	import { api } from '$lib/api/accessapi';
	import { onMount } from 'svelte';

	type StrategySwitch = { timestamp: number; from: string; to: string; scoreBefore?: number; scoreAfter: number };
	type QualityTrend = { timestamp: number; strategyId: string; score: number; queriesReplayed: number; sessionsReplayed: number };
	type BetaAdaptation = { timestamp: number; field: string; oldValue: number; newValue: number; reason: string };
	type ActiveStrategy = { strategyId: string; score: number; scoreHistory: number[]; queriesReplayed: number; sessionsReplayed: number; updatedAt: number };
	type RunStrategy = { strategyId: string; strategyLabel: string; avgScore: number; qualityScore: number; costPenalty: number; parallelismBonus: number; queriesTested: number; totalOverlap: number };
	type Run = {
		timestamp: number;
		kind: 'replay' | 'sweep';
		outcome?: 'completed' | 'converged' | 'reverted';
		bestStrategyId?: string;
		score?: number;
		previousScore?: number;
		revision?: number;
		queriesReplayed?: number;
		sessionsReplayed?: number;
		strategies?: RunStrategy[];
		promoted?: number;
		demoted?: number;
		superseded?: number;
	};
	type InjectionStat = { strategy: string; count: number; upvotes: number; downvotes: number; avgEffectiveness: number; successes: number; failures: number };
	type DreamConfig = { enabled: boolean; replayQueries: number; sweepThreshold: number; switchMargin: number; applyToInjection: boolean; explorationRate: number };
	type TimelineItem =
		| { ts: number; type: 'replay'; run: Run }
		| { ts: number; type: 'sweep'; run: Run }
		| { ts: number; type: 'adaptation'; ad: BetaAdaptation }
		| { ts: number; type: 'switch'; sw: StrategySwitch };

	let active = $state<ActiveStrategy | null>(null);
	let trends = $state<QualityTrend[]>([]);
	let switches = $state<StrategySwitch[]>([]);
	let adaptations = $state<BetaAdaptation[]>([]);
	let runs = $state<Run[]>([]);
	let injectionStats = $state<InjectionStat[]>([]);
	let cfg = $state<DreamConfig | null>(null);
	let loading = $state(true);
	let error = $state('');

	let strategyPerf = $derived((() => {
		const agg: Record<string, { count: number; scoreSum: number; min: number; max: number }> = {};
		for (const t of trends) {
			const e = agg[t.strategyId] ?? { count: 0, scoreSum: 0, min: t.score, max: t.score };
			e.count++;
			e.scoreSum += t.score;
			e.min = Math.min(e.min, t.score);
			e.max = Math.max(e.max, t.score);
			agg[t.strategyId] = e;
		}
		return Object.entries(agg)
			.map(([id, d]) => ({ id, avg: d.scoreSum / d.count, min: d.min, max: d.max, runs: d.count }))
			.sort((a, b) => b.avg - a.avg);
	})());

	let lastReplay = $derived(runs.filter((r) => r.kind === 'replay').sort((a, b) => b.timestamp - a.timestamp)[0] ?? null);
	let lastReplayBadge = $derived(lastReplay ? outcomeBadge(lastReplay) : null);
	let lastRunStrategies = $derived(
		lastReplay?.strategies ? [...lastReplay.strategies].sort((a, b) => b.avgScore - a.avgScore) : []
	);

	let timeline = $derived.by(() => {
		const items: TimelineItem[] = [];
		for (const r of runs)
			items.push(r.kind === 'replay' ? { ts: r.timestamp, type: 'replay', run: r } : { ts: r.timestamp, type: 'sweep', run: r });
		for (const ad of adaptations) items.push({ ts: ad.timestamp, type: 'adaptation', ad });
		for (const sw of switches) items.push({ ts: sw.timestamp, type: 'switch', sw });
		return items.sort((a, b) => b.ts - a.ts).slice(0, 25);
	});

	let chart = $derived.by(() => {
		if (trends.length === 0) return null;
		const w = 700, h = 180, padL = 40, padR = 20, padT = 20, padB = 30;
		const chartW = w - padL - padR;
		const chartH = h - padT - padB;
		const scores = trends.map((t) => t.score);
		const minS = Math.min(...scores, 0);
		const maxS = Math.max(...scores, 1);
		const range = maxS - minS || 1;
		const stamps = trends.map((t) => t.timestamp);
		const minTs = Math.min(...stamps);
		const maxTs = Math.max(...stamps);
		const span = maxTs - minTs;
		// X is time-based; fall back to index spacing when all timestamps are equal
		const xAt = (i: number) =>
			span > 0
				? padL + ((trends[i].timestamp - minTs) / span) * chartW
				: trends.length > 1
					? padL + (i * chartW) / (trends.length - 1)
					: padL + chartW / 2;
		const yAt = (s: number) => padT + chartH - ((s - minS) / range) * chartH;
		const xForTs = (ts: number) =>
			span > 0 ? padL + Math.min(Math.max((ts - minTs) / span, 0), 1) * chartW : padL + chartW / 2;
		const points = trends.map((t, i) => ({ x: xAt(i), y: yAt(t.score), strategyId: t.strategyId }));
		const reverts = runs
			.filter((r) => r.kind === 'replay' && r.outcome === 'reverted')
			.map((r) => ({
				x: xForTs(r.timestamp),
				ts: r.timestamp,
				label: `reverted @ ${fmtTime(r.timestamp)} (score ${fmtScore(r.score)} < prev ${fmtScore(r.previousScore)})`
			}));
		const switchMarks = switches.map((s) => ({
			x: xForTs(s.timestamp),
			ts: s.timestamp,
			label: `switch @ ${fmtTime(s.timestamp)} (${s.from} → ${s.to})`
		}));
		return {
			w, h, padL, padT, chartW, chartH, minS, maxS, points, reverts, switchMarks,
			polyline: points.map((p) => `${p.x},${p.y}`).join(' '),
			firstLabel: fmtTime(minTs),
			lastLabel: fmtTime(maxTs)
		};
	});

	function ago(ts: number) {
		const ms = Date.now() - ts;
		if (ms < 60000) return `${Math.round(ms / 1000)}s ago`;
		if (ms < 3600000) return `${Math.round(ms / 60000)}m ago`;
		if (ms < 86400000) return `${Math.round(ms / 3600000)}h ago`;
		return `${Math.round(ms / 86400000)}d ago`;
	}

	function fmtTime(ts: number) {
		return new Date(ts).toLocaleString(undefined, {
			month: 'short',
			day: 'numeric',
			hour: '2-digit',
			minute: '2-digit'
		});
	}

	function fmtScore(v?: number) {
		return v !== undefined ? v.toFixed(3) : '—';
	}

	function strategyColor(id: string) {
		if (id === 'cross-encoder') return 'preset-filled-success-500';
		if (id.startsWith('intent-')) return 'preset-filled-warning-500';
		return 'preset-filled-primary-500';
	}

	function outcomeBadge(run: Run) {
		switch (run.outcome) {
			case 'reverted':
				return { cls: 'preset-filled-error-500', label: `↩ reverted (rev ${run.revision ?? '?'})` };
			case 'converged':
				return { cls: 'preset-filled-warning-500', label: '≈ converged' };
			case 'completed':
				return { cls: 'preset-tonal', label: '✓ completed' };
			default:
				return { cls: 'preset-tonal', label: '✓ completed' };
		}
	}

	onMount(async () => {
		try {
			const data = await api.dreamRsi();
			active = data.activeStrategy;
			trends = data.history.trends;
			switches = data.history.switches;
			adaptations = data.history.adaptations;
			runs = data.history.runs;
			injectionStats = data.injectionStats;
			cfg = data.config;
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		} finally {
			loading = false;
		}
	});
</script>

<div class="space-y-4">
	<div class="card preset-filled-surface-100 p-4">
		<h3 class="h3">Dream-RSI &mdash; Recursive Self-Improvement</h3>
		<p class="text-sm opacity-70 mt-1">Strategy evolution, score trends, and adaptive parameters from the replay evaluator.</p>
		{#if cfg}
			<div class="flex flex-wrap gap-2 mt-3">
				<span class="badge preset-tonal text-[10px] {cfg.enabled ? 'text-success-500' : 'text-error-500'}">{cfg.enabled ? 'enabled' : 'disabled'}</span>
				<span class="badge preset-tonal text-[10px]">switchMargin {cfg.switchMargin.toFixed(2)}</span>
				<span class="badge preset-tonal text-[10px]">explorationRate {cfg.explorationRate.toFixed(2)}</span>
				<span class="badge preset-tonal text-[10px]">sweepThreshold {cfg.sweepThreshold.toFixed(2)}</span>
				<span class="badge preset-tonal text-[10px]">applyToInjection {cfg.applyToInjection ? 'on' : 'off'}</span>
				<span class="badge preset-tonal text-[10px]">replayQueries {cfg.replayQueries}</span>
			</div>
		{/if}
	</div>

	{#if loading}
		<div class="card p-6 text-sm opacity-70">Loading Dream-RSI data&hellip;</div>
	{:else if error}
		<div class="card preset-tonal p-4 text-sm text-error-500">{error}</div>
	{:else if !active}
		<div class="card preset-outlined-surface-200 p-8 text-center space-y-2">
			<div class="text-3xl">&circ;</div>
			<div class="h4">No active strategy yet</div>
			<p class="text-sm opacity-70">Dream-RSI runs at session idle. Chat a bit and it will evaluate retrieval strategies automatically.</p>
		</div>
	{:else}
		<!-- Active strategy stats + last run outcome -->
		<div class="grid grid-cols-2 md:grid-cols-6 gap-3">
			<div class="card preset-tonal p-4">
				<div class="text-xs opacity-70">Active Strategy</div>
				<div class="h2 text-secondary-500">{active.strategyId}</div>
			</div>
			<div class="card preset-tonal p-4">
				<div class="text-xs opacity-70">Score</div>
				<div class="h2 text-success-500">{active.score.toFixed(3)}</div>
			</div>
			<div class="card preset-tonal p-4">
				<div class="text-xs opacity-70">Queries</div>
				<div class="h2">{active.queriesReplayed}</div>
			</div>
			<div class="card preset-tonal p-4">
				<div class="text-xs opacity-70">Sessions</div>
				<div class="h2">{active.sessionsReplayed}</div>
			</div>
			<div class="card preset-tonal p-4">
				<div class="text-xs opacity-70">Updated</div>
				<div class="text-sm mt-1 opacity-80">{ago(active.updatedAt)}</div>
			</div>
			<div class="card preset-tonal p-4">
				<div class="text-xs opacity-70">Last Run</div>
				{#if lastReplay && lastReplayBadge}
					<div class="mt-1 space-y-1">
						<span class="badge {lastReplayBadge.cls} text-[10px]">{lastReplayBadge.label}</span>
						<div class="text-sm font-mono">
							{fmtScore(lastReplay.score)}
							{#if lastReplay.previousScore !== undefined}
								<span class="opacity-60">prev {fmtScore(lastReplay.previousScore)}</span>
							{/if}
						</div>
					</div>
				{:else}
					<div class="text-sm mt-1 opacity-60">no runs yet</div>
				{/if}
			</div>
		</div>

		<!-- Score Trend SVG with revert + switch markers -->
		<div class="card preset-outlined-surface-200 p-4 space-y-3">
			<h4 class="h5">Score Trend</h4>
			{#if !chart}
				<div class="text-xs opacity-70">No score data yet</div>
			{:else}
				<svg viewBox="0 0 {chart.w} {chart.h}" class="w-full" style="height:180px;">
					<line x1={chart.padL} y1={chart.padT + chart.chartH} x2={chart.padL + chart.chartW} y2={chart.padT + chart.chartH} stroke="rgba(255,255,255,0.1)" />
					<line x1={chart.padL} y1={chart.padT} x2={chart.padL} y2={chart.padT + chart.chartH} stroke="rgba(255,255,255,0.1)" />
					<polyline points={chart.polyline} fill="none" stroke="#6af" stroke-width="2" />
					{#each chart.points as p, i (i)}
						<circle cx={p.x} cy={p.y} r="4" class={p.strategyId === 'cross-encoder' ? 'fill-success-500' : 'fill-primary-500'} />
					{/each}
					{#each chart.reverts as m, i (m.ts + '-' + i)}
						<g>
							<title>{m.label}</title>
							<line x1={m.x} y1={chart.padT} x2={m.x} y2={chart.padT + chart.chartH} stroke="#f87171" stroke-width="1" stroke-dasharray="4 4" />
							<line x1={m.x - 5} y1={chart.padT + 7} x2={m.x + 5} y2={chart.padT + 17} stroke="#f87171" stroke-width="2" />
							<line x1={m.x - 5} y1={chart.padT + 17} x2={m.x + 5} y2={chart.padT + 7} stroke="#f87171" stroke-width="2" />
						</g>
					{/each}
					{#each chart.switchMarks as m, i (m.ts + '-' + i)}
						<g>
							<title>{m.label}</title>
							<polygon
								points="{m.x - 5},{chart.padT + chart.chartH - 2} {m.x + 5},{chart.padT + chart.chartH - 2} {m.x},{chart.padT + chart.chartH - 11}"
								fill="#fbbf24"
							/>
						</g>
					{/each}
					<text x={chart.padL - 4} y={chart.padT + 4} text-anchor="end" fill="#888" font-size="9">{chart.maxS.toFixed(2)}</text>
					<text x={chart.padL - 4} y={chart.padT + chart.chartH + 4} text-anchor="end" fill="#888" font-size="9">{chart.minS.toFixed(2)}</text>
					<text x={chart.padL} y={chart.h - 6} fill="#888" font-size="9">{chart.firstLabel}</text>
					<text x={chart.padL + chart.chartW} y={chart.h - 6} text-anchor="end" fill="#888" font-size="9">{chart.lastLabel}</text>
				</svg>
			{/if}
		</div>

		<!-- Activity timeline (2/3) + last run breakdown (1/3) -->
		<div class="grid md:grid-cols-3 gap-4">
			<div class="card preset-outlined-surface-200 p-4 space-y-3 md:col-span-2">
				<h4 class="h5">Activity Timeline</h4>
				{#if timeline.length === 0}
					<div class="text-xs opacity-70">No activity recorded yet</div>
				{:else}
					<div class="space-y-2">
						{#each timeline as item, i (`${item.ts}-${item.type}-${i}`)}
							<div class="flex items-center gap-2 text-xs border-b border-surface-200 dark:border-surface-700 pb-2">
								<span class="opacity-60 w-16 shrink-0">{ago(item.ts)}</span>
								{#if item.type === 'replay'}
									<span class="badge preset-tonal text-[10px]">replay</span>
									{#if item.run.outcome === 'reverted'}
										<span class="text-error-500">score {fmtScore(item.run.score)} &lt; prev {fmtScore(item.run.previousScore)} &mdash; reverted to rev {item.run.revision ?? '?'}</span>
									{:else if item.run.outcome === 'converged'}
										<span class="text-warning-500">converged at {fmtScore(item.run.score)}</span>
									{:else}
										<span>score {fmtScore(item.run.score)} &rarr; {item.run.bestStrategyId ?? '—'}</span>
									{/if}
									{#if item.run.queriesReplayed !== undefined}
										<span class="opacity-60">{item.run.queriesReplayed}q</span>
									{/if}
								{:else if item.type === 'sweep'}
									<span class="badge preset-tonal text-[10px]">sweep</span>
									<span class="text-success-500">{item.run.promoted ?? 0}&uarr;</span>
									<span class="text-error-500">{item.run.demoted ?? 0}&darr;</span>
									<span class="opacity-60">{item.run.superseded ?? 0}&times;</span>
								{:else if item.type === 'adaptation'}
									<span class="badge preset-tonal text-[10px]">&beta;</span>
									<span class="font-mono">{item.ad.field}: {item.ad.oldValue.toFixed(3)} &rarr; {item.ad.newValue.toFixed(3)}</span>
									<span class="badge preset-tonal text-[10px]">{item.ad.reason}</span>
								{:else}
									<span class="badge preset-tonal text-[10px]">switch</span>
									<span class="badge preset-tonal text-[10px]">{item.sw.from}</span>
									<span class="opacity-50">&rarr;</span>
									<span class="badge {strategyColor(item.sw.to)} text-[10px]">{item.sw.to}</span>
									{#if item.sw.scoreBefore !== undefined}
										<span class="opacity-60">{item.sw.scoreBefore.toFixed(3)} &rarr; {item.sw.scoreAfter.toFixed(3)}</span>
									{:else}
										<span class="opacity-60">{item.sw.scoreAfter.toFixed(3)}</span>
									{/if}
								{/if}
							</div>
						{/each}
					</div>
				{/if}
			</div>

			<div class="card preset-outlined-surface-200 p-4 space-y-3">
				<h4 class="h5">Last Run Breakdown</h4>
				{#if !lastReplay}
					<div class="text-xs opacity-70">No replay runs yet</div>
				{:else}
					<div class="flex flex-wrap items-center gap-2 text-xs">
						<span class="opacity-70">Last run &mdash; {ago(lastReplay.timestamp)}</span>
						{#if lastReplayBadge}
							<span class="badge {lastReplayBadge.cls} text-[10px]">{lastReplayBadge.label}</span>
						{/if}
						{#if lastReplay.revision !== undefined}
							<span class="badge preset-tonal text-[10px]">rev {lastReplay.revision}</span>
						{/if}
						<span class="opacity-70">{lastReplay.queriesReplayed ?? 0}q / {lastReplay.sessionsReplayed ?? 0}s</span>
					</div>
					{#if lastRunStrategies.length === 0}
						<div class="text-xs opacity-70">No per-strategy breakdown for this run</div>
					{:else}
						<div class="overflow-auto">
							<table class="table table-hover w-full text-xs">
								<thead>
									<tr class="opacity-70">
										<th class="text-left p-2">Strategy</th>
										<th class="text-right p-2">Score</th>
										<th class="text-right p-2">Quality</th>
										<th class="text-right p-2">Cost</th>
										<th class="text-right p-2">Bonus</th>
										<th class="text-right p-2">Overlap</th>
									</tr>
								</thead>
								<tbody>
									{#each lastRunStrategies as st (st.strategyId)}
										<tr class={st.strategyId === lastReplay.bestStrategyId ? 'preset-tonal' : ''}>
											<td class="p-2">
												<span class="badge {strategyColor(st.strategyId)} text-[10px]">{st.strategyId}</span>
												{#if st.strategyId === lastReplay.bestStrategyId}<span class="text-success-500 ml-1">&starf;</span>{/if}
											</td>
											<td class="p-2 text-right font-mono">{st.avgScore.toFixed(3)}</td>
											<td class="p-2 text-right font-mono">{st.qualityScore.toFixed(3)}</td>
											<td class="p-2 text-right font-mono">{st.costPenalty.toFixed(2)}</td>
											<td class="p-2 text-right font-mono">{st.parallelismBonus.toFixed(2)}</td>
											<td class="p-2 text-right font-mono opacity-70">{st.totalOverlap.toFixed(2)}</td>
										</tr>
									{/each}
								</tbody>
							</table>
						</div>
					{/if}
				{/if}
			</div>
		</div>

		<!-- Injection feedback -->
		<div class="card preset-outlined-surface-200 p-4 space-y-3">
			<h4 class="h5">Injection Feedback</h4>
			{#if injectionStats.length === 0}
				<div class="text-xs opacity-70">No injection feedback yet</div>
			{:else}
				<div class="overflow-auto">
					<table class="table table-hover w-full text-xs">
						<thead>
							<tr class="opacity-70">
								<th class="text-left p-2">Strategy</th>
								<th class="text-right p-2">Injections</th>
								<th class="text-right p-2">&uarr; Upvotes</th>
								<th class="text-right p-2">&darr; Downvotes</th>
								<th class="text-right p-2">Avg Effectiveness</th>
								<th class="text-right p-2">Outcome</th>
							</tr>
						</thead>
						<tbody>
							{#each injectionStats as st (st.strategy)}
								<tr>
									<td class="p-2"><span class="badge {strategyColor(st.strategy)} text-[10px]">{st.strategy}</span></td>
									<td class="p-2 text-right">{st.count}</td>
									<td class="p-2 text-right text-success-500">{st.upvotes}</td>
									<td class="p-2 text-right text-error-500">{st.downvotes}</td>
									<td class="p-2 text-right font-mono">{st.avgEffectiveness.toFixed(3)}</td>
									<td class="p-2 text-right font-mono">
										{#if st.successes === 0 && st.failures === 0}
											<span class="opacity-60">&mdash;</span>
										{:else}
											<span class="text-success-500">{st.successes}&#10003;</span>
											<span class="opacity-50"> / </span>
											<span class="text-error-500">{st.failures}&#10005;</span>
										{/if}
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				<p class="text-[11px] opacity-60">Grouped from injection_metrics by rerank strategy; '(unrecorded)' rows predate rerank tracking.</p>
			{/if}
		</div>

		<!-- Strategy Performance Table -->
		<div class="card preset-outlined-surface-200 p-4 space-y-3">
			<h4 class="h5">Strategy Performance</h4>
			{#if strategyPerf.length === 0}
				<div class="text-xs opacity-70">No strategies evaluated yet</div>
			{:else}
				<div class="overflow-auto">
					<table class="table table-hover w-full text-xs">
						<thead>
							<tr class="opacity-70">
								<th class="text-left p-2">Strategy</th>
								<th class="text-right p-2">Avg</th>
								<th class="text-right p-2">Min</th>
								<th class="text-right p-2">Max</th>
								<th class="text-right p-2">Runs</th>
							</tr>
						</thead>
						<tbody>
							{#each strategyPerf as s (s.id)}
								<tr class="hover:preset-tonal {s.id === active.strategyId ? 'preset-tonal' : ''}">
									<td class="p-2">
										<span class="badge {strategyColor(s.id)} text-[10px]">{s.id}</span>
										{#if s.id === active.strategyId}<span class="text-success-500 ml-1">&starf;</span>{/if}
									</td>
									<td class="p-2 text-right font-mono">{s.avg.toFixed(3)}</td>
									<td class="p-2 text-right font-mono opacity-70">{s.min.toFixed(3)}</td>
									<td class="p-2 text-right font-mono opacity-70">{s.max.toFixed(3)}</td>
									<td class="p-2 text-right">{s.runs}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		</div>
	{/if}
</div>
