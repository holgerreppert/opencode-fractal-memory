<script lang="ts">
	import { onMount } from 'svelte';
	import { api } from '$lib/api/accessapi';
	import type { GraphEdgeData, GraphInfo, GraphNodeData } from '$lib/api/accessapi';
	import GraphD3 from '$lib/components/GraphD3.svelte';
	import Modal from '$lib/components/ui/Modal.svelte';

	type Rel = 'callers' | 'callees' | 'call_chain' | 'imports' | 'dependents' | 'explain';

	/** selected node: graph-export shape + optional degree read by the popup */
	type SelectedNode = GraphNodeData & { degree?: number | undefined };
	/** row rendered in the relations list (SymbolRef / file path / chain entry) */
	type RelRow = {
		id?: string | undefined;
		label?: string | undefined;
		name?: string | undefined;
		kind?: string | undefined;
		relation?: string | undefined;
		file?: string | undefined;
		line?: number | undefined;
		depth?: number | undefined;
	};
	/** callers/callees pair from GET /api/graph/relations (query.ts CallerResult) */
	type RelPair = { caller: RelRow; callee: RelRow };

	let data = $state<{ nodes: GraphNodeData[]; edges: GraphEdgeData[] } | null>(null);
	let info = $state<GraphInfo | null>(null);
	let query = $state('');
	let selected = $state<SelectedNode | null>(null);
	let popupOpen = $state(false);
	let popupHeight = $state(700);
	let loading = $state(true);
	let error = $state('');
	let building = $state(false);
	let graphRef = $state<{ focusOnNode: (id: string) => void } | null>(null);

	let relTab = $state<Rel>('callers');
	let relRows = $state<RelRow[]>([]);
	let relLoading = $state(false);
	let relError = $state('');

	const REL_TABS: { id: Rel; label: string }[] = [
		{ id: 'callers', label: 'Callers' },
		{ id: 'callees', label: 'Callees' },
		{ id: 'call_chain', label: 'Call chain' },
		{ id: 'imports', label: 'Imports' },
		{ id: 'dependents', label: 'Dependents' },
		{ id: 'explain', label: 'Neighbors' }
	];

	async function loadAll() {
		try {
			const [exp, inf] = await Promise.all([api.graph(''), api.graphInfo()]);
			if (exp.error) {
				error = exp.error;
				loading = false;
				return;
			}
			data = { nodes: exp.nodes ?? [], edges: exp.edges ?? [] };
			info = inf.built ? inf : null;
			loading = false;
		} catch (e) {
			error = String(e);
			loading = false;
		}
	}

	onMount(() => {
		popupHeight = Math.round(window.innerHeight * 0.7); // max-h-[70vh] for the node popup
		loadAll();
	});

	function shortFile(f?: string | undefined): string {
		if (!f) return '';
		const parts = f.split('/');
		return parts.slice(-2).join('/');
	}

	// callers/callees come back as {caller, callee} pairs — show the other side
	function otherSide(pair: RelPair, tab: Rel): RelRow {
		return tab === 'callers' ? pair.caller : pair.callee;
	}

	async function loadRelations(node: GraphNodeData, tab: Rel) {
		relLoading = true;
		relError = '';
		relRows = [];
		try {
			let rows: RelRow[] = [];
			if (tab === 'imports' || tab === 'dependents') {
				const paths = (await api.graphRelations({ relation: tab, file: node.file ?? '' })) as string[];
				rows = (paths ?? []).map((p) => ({
					id: `file::${p}`,
					label: p.split('/').pop() ?? p,
					kind: 'file',
					file: p,
					line: 0
				}));
			} else if (tab === 'explain') {
				const res = (await api.graphRelations({ relation: 'explain', id: node.id })) as {
					neighbors?: RelRow[];
				} | null;
				rows = res?.neighbors ?? [];
			} else if (tab === 'call_chain') {
				const res = (await api.graphRelations({ relation: tab, name: node.label ?? '', depth: '3' })) as
					| { chain?: Array<{ depth: number; callers?: RelRow[] }> }
					| null;
				rows = (res?.chain ?? []).flatMap((entry) =>
					(entry.callers ?? []).map((c) => ({ ...c, depth: entry.depth }))
				);
			} else {
				const pairs = (await api.graphRelations({ relation: tab, name: node.label ?? '' })) as RelPair[];
				rows = (pairs ?? []).map((p) => otherSide(p, tab));
			}
			relRows = rows;
		} catch (e) {
			relError = String(e);
		}
		relLoading = false;
	}

	function selectNode(node: SelectedNode | null) {
		selected = node;
		popupOpen = node !== null;
		if (node) loadRelations(node, relTab);
		else {
			relRows = [];
			relError = '';
		}
	}

	function setTab(tab: Rel) {
		relTab = tab;
		if (selected) loadRelations(selected, tab);
	}

	// Click a relation result: focus it in the layout and make it the new center
	function jump(row: RelRow) {
		let node = row.id ? data?.nodes.find((n) => n.id === row.id) : undefined;
		if (!node && row.label) {
			node = data?.nodes.find(
				(n) =>
					n.label === row.label &&
					(!row.file || n.file === row.file) &&
					(row.line == null || n.line === row.line)
			);
		}
		if (node) {
			selectNode(node);
			graphRef?.focusOnNode?.(node.id);
		} else {
			query = row.label ?? row.name ?? '';
		}
	}

	async function rebuild() {
		building = true;
		error = '';
		try {
			await api.graphBuild();
			await loadAll();
		} catch (e) {
			error = String(e);
		}
		building = false;
	}
</script>

<div class="space-y-4">
	<div class="card preset-filled-surface-100 p-4 flex flex-wrap justify-between items-center gap-3">
		<div>
			<h3 class="h3">Code Graph</h3>
			<p class="text-sm text-surface-500">
				D3 force layout. Click a node for details — explore callers/callees/imports, then click a result to jump to it.
			</p>
		</div>
		<div class="flex gap-2 items-center flex-wrap">
			<input
				class="input w-[220px] rounded-full text-sm"
				placeholder="Search label/file…"
				bind:value={query}
			/>
			{#if data}
				<span class="badge preset-tonal text-xs">{data.nodes.length} nodes · {data.edges.length} edges</span>
			{/if}
			<button class="btn btn-sm preset-tonal rounded-full" onclick={rebuild} disabled={building}>
				{building ? 'Building…' : 'Rebuild'}
			</button>
		</div>
	</div>

	{#if info?.stats}
		<div class="card preset-filled-surface-100 p-3 flex flex-wrap gap-2 items-center text-xs">
			<span class="badge preset-tonal">{info.stats.files} files</span>
			<span class="badge preset-tonal">{info.stats.symbols} symbols</span>
			<span class="badge preset-tonal">{info.stats.edges} edges</span>
			<span class="badge preset-tonal">{info.stats.communities} communities</span>
			{#if info.godNodes?.length}
				<span class="text-surface-500 ml-2">God nodes:</span>
				{#each info.godNodes.slice(0, 5) as g (g.label)}
					<button
						class="chip preset-tonal"
						title={g.file}
						onclick={() => jump({ label: g.label, file: g.file, line: g.line })}
					>
						{g.label} · {g.degree}
					</button>
				{/each}
			{/if}
		</div>
	{/if}

	{#if loading}
		<div class="card preset-filled-surface-100 p-6 text-sm text-surface-500 animate-pulse">Loading graph…</div>
	{:else if error}
		<div class="card preset-filled-error-500 p-6 text-sm">{error}</div>
	{:else if data}
		<GraphD3 bind:this={graphRef} {data} {query} onSelect={(n) => selectNode(n)} />
		<Modal
			bind:open={popupOpen}
			title={selected?.label ?? 'Node details'}
			width={512}
			height={popupHeight}
			onClose={() => selectNode(null)}
		>
			{#if selected}
				<div class="space-y-3">
					<div class="flex gap-2 text-xs flex-wrap">
						<span class="badge preset-tonal">{selected.type}</span>
						<span class="badge preset-tonal">{selected.kind ?? '—'}</span>
						<span class="badge preset-tonal">{selected.community ?? '—'}</span>
					</div>
					{#if selected.file}
						<div class="text-xs font-mono text-surface-500">
							{selected.file}{selected.line ? `:${selected.line}` : ''}
						</div>
					{/if}
					<div class="text-xs text-surface-500">degree {selected.degree ?? 0}</div>

					<div class="flex gap-1 flex-wrap pt-1">
						{#each REL_TABS as tab (tab.id)}
							<button
								class="chip {relTab === tab.id ? 'preset-filled-primary-500' : 'preset-tonal'}"
								onclick={() => setTab(tab.id)}
							>
								{tab.label}
							</button>
						{/each}
					</div>

					{#if relLoading}
						<div class="text-xs text-surface-500 animate-pulse">Loading {relTab}…</div>
					{:else if relError}
						<div class="text-xs text-error-500">{relError}</div>
					{:else if relRows.length === 0}
						<div class="text-xs text-surface-500">No {relTab} found.</div>
					{:else}
						<ul class="divide-y divide-surface-200 max-h-[260px] overflow-y-auto rounded-xl">
							{#each relRows as row, i (`${row.id ?? row.label}-${i}`)}
								<li>
									<button
										class="w-full text-left px-2 py-1.5 hover:bg-surface-200/60 flex items-center gap-2 text-xs"
										onclick={() => jump(row)}
									>
										<span class="badge preset-tonal text-[10px]">{row.kind ?? row.relation ?? 'file'}</span>
										<span class="font-medium truncate">{row.label ?? row.name}</span>
										{#if row.depth != null}
											<span class="text-surface-400 shrink-0">d{row.depth}</span>
										{/if}
										<span class="ml-auto font-mono text-surface-500 truncate shrink">
											{shortFile(row.file)}{row.line ? `:${row.line}` : ''}
										</span>
									</button>
								</li>
							{/each}
						</ul>
					{/if}
				</div>
			{/if}
		</Modal>
	{/if}
</div>
