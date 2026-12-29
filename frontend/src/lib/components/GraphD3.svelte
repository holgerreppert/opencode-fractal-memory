<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import * as d3 from 'd3';
	import type { GraphNodeData, GraphEdgeData } from '$lib/api/accessapi';

	const GRAPH_COLORS = [
		'#4a9eff','#34d399','#fb923c','#a78bfa','#f472b6',
		'#fbbf24','#f87171','#22d3ee','#c084fc','#2dd4bf',
		'#fde047','#fca5a5','#818cf8','#e879f9','#38bdf8',
	];
	const EDGE_COLORS: Record<string, string> = { calls: '#4a9eff', imports: '#34d399', references: '#eab308', extends: '#a78bfa' };
	const EDGE_OPACITIES: Record<string, number> = { EXTRACTED: 0.6, INFERRED: 0.3, AMBIGUOUS: 0.15 };

	/** node as the force simulation knows it: API data + derived render fields */
	type SimNode = GraphNodeData & { label: string; degree: number; communityColor: string; x: number; y: number };
	/** edge — source/target are API strings until d3.forceLink resolves them to node refs */
	type SimLink = Omit<GraphEdgeData, 'source' | 'target'> & { source: SimNode | string; target: SimNode | string };

	let { data = null, query = '', onSelect } = $props<{
		data: { nodes: GraphNodeData[]; edges: GraphEdgeData[] } | null;
		query?: string;
		onSelect?: (n: SimNode | null) => void;
	}>();

	let containerEl: HTMLDivElement | undefined = $state(undefined);
	let svg: d3.Selection<SVGSVGElement, unknown, null, undefined> | null = null;
	let containerGroup: d3.Selection<SVGGElement, unknown, null, undefined> | null = null;
	let linkGroup: d3.Selection<SVGGElement, unknown, null, undefined> | null = null;
	let nodeGroup: d3.Selection<SVGGElement, unknown, null, undefined> | null = null;
	let labelGroup: d3.Selection<SVGGElement, unknown, null, undefined> | null = null;
	let simulation: d3.Simulation<SimNode, SimLink> | null = null;
	let zoom: d3.ZoomBehavior<SVGSVGElement, unknown> | null = null;
	type Tip = { x: number; y: number; label: string; type: string; kind: string; file: string; line: number; degree: number; community: string };
	let tip = $state<Tip | null>(null);
	let nodeMap = new SvelteMap<string, SimNode>();
	let nodes: SimNode[] = [];
	let edges: SimLink[] = [];
	let ro: ResizeObserver | null = null;

	/** forceLink swaps string ids for node refs mid-flight — narrow for the accessors */
	const linkNodeId = (v: SimNode | string): string => (typeof v === 'object' ? v.id : v);
	const linkCoord = (v: SimNode | string, axis: 'x' | 'y'): number => (typeof v === 'object' ? v[axis] : 0);

	function communityColor(c: string | number | null | undefined) {
		if (c === undefined || c === null || c === '') return '#888';
		const idx = (typeof c === 'string' ? parseInt(c, 10) || 0 : c) % GRAPH_COLORS.length;
		return GRAPH_COLORS[idx] ?? '#888';
	}

	function initSvg() {
		if (!containerEl) return;
		const w = containerEl.clientWidth || 800;
		const h = containerEl.clientHeight || 600;
		svg = d3.select(containerEl).append('svg')
			.attr('width', w).attr('height', h)
			.style('background', '#0a0a0f').style('cursor', 'grab').style('display','block');

		const defs = svg.append('defs');
		for (const [rel, color] of Object.entries(EDGE_COLORS)) {
			defs.append('marker').attr('id', `arrow-${rel}`).attr('viewBox','0 -5 10 10').attr('refX',20).attr('refY',0)
				.attr('markerWidth',8).attr('markerHeight',8).attr('orient','auto')
				.append('path').attr('d','M0,-5L10,0L0,5').attr('fill', color).attr('opacity',0.6);
		}
		zoom = d3.zoom<SVGSVGElement, unknown>().scaleExtent([0.1, 8]).on('zoom', (e) => containerGroup?.attr('transform', String(e.transform)));
		svg.call(zoom);
		containerGroup = svg.append('g').attr('class','graph-container');
		linkGroup = containerGroup.append('g').attr('class','links');
		nodeGroup = containerGroup.append('g').attr('class','nodes');
		labelGroup = containerGroup.append('g').attr('class','labels');
		svg.on('click', () => onSelect?.(null));
		ro = new ResizeObserver(() => onResize());
		ro.observe(containerEl);
	}

	function onResize() {
		if (!containerEl || !svg) return;
		const w = containerEl.clientWidth; const h = containerEl.clientHeight;
		svg.attr('width', w).attr('height', h);
		if (simulation) simulation.alpha(0.3).restart();
	}

	function loadFromData(raw: { nodes: GraphNodeData[]; edges: GraphEdgeData[] }) {
		const w = containerEl?.clientWidth || 800;
		const h = containerEl?.clientHeight || 600;
		// cap large graphs — keep highest-degree nodes (matches graphology tip: avoid iterating twice, use degreeMap once)
		let srcNodes = raw.nodes;
		if (srcNodes.length > 400) {
			const degTmp = new SvelteMap<string, number>();
			for (const e of raw.edges) { degTmp.set(e.source,(degTmp.get(e.source)||0)+1); degTmp.set(e.target,(degTmp.get(e.target)||0)+1); }
			srcNodes = [...raw.nodes].sort((a,b)=> (degTmp.get(b.id)||0)-(degTmp.get(a.id)||0)).slice(0,400);
		}
		const keepIds = new Set(srcNodes.map((n)=> n.id));
		nodes = srcNodes.map((n) => ({
			...n, label: n.label ?? n.id, degree: 0,
			communityColor: communityColor(n.community),
			x: w/2 + (Math.random()-0.5)*600, y: h/2 + (Math.random()-0.5)*600,
		}));
		nodeMap.clear();
		nodes.forEach(n => nodeMap.set(n.id, n));
		edges = raw.edges.filter((e) => keepIds.has(e.source) && keepIds.has(e.target)).map((e) => ({...e}));
		const deg = new SvelteMap<string,number>();
		for (const e of edges) { const s = linkNodeId(e.source); const t = linkNodeId(e.target); deg.set(s,(deg.get(s)||0)+1); deg.set(t,(deg.get(t)||0)+1); }
		for (const n of nodes) n.degree = deg.get(n.id) || 0;
		render();
		if (query) applySearch(query);
	}

	function render() {
		if (!svg || !linkGroup || !nodeGroup || !labelGroup) return;
		linkGroup.selectAll('*').remove(); nodeGroup.selectAll('*').remove(); labelGroup.selectAll('*').remove();

		const link = linkGroup.selectAll('line').data(edges).join('line')
			.attr('stroke', (d) => EDGE_COLORS[d.relation ?? ''] ?? '#666')
			.attr('stroke-opacity', (d) => EDGE_OPACITIES[d.confidence ?? ''] ?? 0.3)
			.attr('stroke-width', (d) => d.confidence === 'EXTRACTED' ? 2 : 1)
			.attr('marker-end', (d) => `url(#arrow-${d.relation})`);

		const node = nodeGroup.selectAll('g.node').data(nodes).join('g')
			.attr('class','node').style('cursor','pointer')
			.on('mouseenter', (event, d) => onHover(event,d))
			.on('mousemove', (event) => onTooltipMove(event))
			.on('mouseleave', () => onLeave())
			.on('click', (event,d) => { event.stopPropagation(); onSelect?.(d); });

		node.append('circle')
			.attr('class','main-circle')
			.attr('r', (d) => Math.max(4, Math.min(12, 3 + Math.sqrt(d.degree||0)*1.5)))
			.attr('fill', (d) => d.communityColor)
			.attr('stroke', (d) => d3.color(d.communityColor)?.darker(0.5).toString() ?? null)
			.attr('stroke-width',1.5);
		node.append('circle')
			.attr('r', (d) => Math.max(4, Math.min(12, 3 + Math.sqrt(d.degree||0)*1.5))+2)
			.attr('fill','none').attr('stroke',(d)=>d.communityColor).attr('stroke-width',2).attr('opacity',0).attr('class','highlight-ring');

		const label = labelGroup.selectAll('text').data(nodes).join('text')
			.attr('dx', (d) => Math.max(4, Math.min(12, 3 + Math.sqrt(d.degree||0)*1.5))+4)
			.attr('dy',4).attr('fill','#ccc').attr('font-size','11px').attr('font-family','Inter, sans-serif')
			.text((d) => d.label.length>30 ? d.label.slice(0,30)+'…' : d.label);

		if (simulation) simulation.stop();
		const w = containerEl?.clientWidth || 800; const h = containerEl?.clientHeight || 600;
		const manyBody = d3.forceManyBody<SimNode>().strength((d)=> -(40 + Math.min(d.degree||0, 20)*3));
		// graphology tip: forEach* is fastest, but D3 here — reduce n² force cost for large graphs
		if (nodes.length > 200) manyBody.distanceMax(300);
		simulation = d3.forceSimulation<SimNode, SimLink>(nodes)
			.force('link', d3.forceLink<SimNode, SimLink>(edges).id((d)=>d.id).distance((d)=>{
				const s = nodeMap.get(linkNodeId(d.source)); const t = nodeMap.get(linkNodeId(d.target));
				const sd = s ? Math.sqrt(s.degree||0) : 3; const td = t ? Math.sqrt(t.degree||0) : 3;
				return (sd+td)*10+110;
			}).strength((d)=> d.confidence==='EXTRACTED'?0.6:0.3))
			.force('charge', manyBody)
			.force('center', d3.forceCenter(w/2, h/2))
			.force('collision', d3.forceCollide<SimNode>().radius((d)=> Math.max(4, Math.min(12, 3 + Math.sqrt(d.degree||0)*1.5))+16))
			.alphaDecay(nodes.length > 200 ? 0.04 : 0.02)
			.on('tick', () => {
				link.attr('x1',(d)=>linkCoord(d.source,'x')).attr('y1',(d)=>linkCoord(d.source,'y')).attr('x2',(d)=>linkCoord(d.target,'x')).attr('y2',(d)=>linkCoord(d.target,'y'));
				node.attr('transform',(d)=>`translate(${d.x},${d.y})`);
				label.attr('x',(d)=>d.x).attr('y',(d)=>d.y);
			});
	}

	function onHover(event: MouseEvent, d: SimNode) {
		tip = {
			x: event.clientX + 15,
			y: event.clientY + 15,
			label: d.label,
			type: d.type ?? '',
			kind: d.kind ?? '',
			file: d.file ?? '',
			line: d.line ?? 0,
			degree: d.degree || 0,
			community: String(d.community ?? '—')
		};
		const target = event.currentTarget;
		if (target instanceof Element) d3.select(target).select('.highlight-ring').attr('opacity',0.4);
	}
	function onTooltipMove(event: MouseEvent) {
		if (!tip) return;
		tip = { ...tip, x: event.clientX + 15, y: event.clientY + 15 };
	}
	function onLeave() {
		tip = null;
		containerGroup?.selectAll('.highlight-ring').attr('opacity',0);
	}

	// single source of truth for node/label/link match logic (label or file contains q)
	type SearchableNode = { label?: string | null; file?: string | null; communityColor?: string | null };
	function matches(d: SearchableNode, q: string): boolean {
		const qq = q.toLowerCase();
		return String(d.label ?? '').toLowerCase().includes(qq) || String(d.file ?? '').toLowerCase().includes(qq);
	}

	export function highlightSearch(q: string) { applySearch(q); }
	function applySearch(q: string) {
		if (!nodeGroup || !labelGroup || !linkGroup) return;
		if (!q?.trim()) {
			// clear → restore exactly the render() defaults
			nodeGroup.selectAll<SVGGElement, SimNode>('g.node').attr('opacity', 1);
			nodeGroup.selectAll<SVGGElement, SimNode>('g.node .main-circle').attr('stroke-width', 1.5);
			nodeGroup.selectAll<SVGCircleElement, SimNode>('g.node .highlight-ring')
				.attr('opacity', 0)
				.attr('stroke', (d) => d.communityColor)
				.attr('stroke-width', 2);
			labelGroup.selectAll<SVGTextElement, SimNode>('text')
				.attr('opacity', 1)
				.attr('fill', '#ccc')
				.attr('font-size', '11px')
				.attr('font-weight', null);
			linkGroup.selectAll<SVGLineElement, SimLink>('line').attr('stroke-opacity', (d)=> EDGE_OPACITIES[d.confidence ?? ''] ?? 0.3);
			return;
		}
		const isMatch = (d: SearchableNode) => matches(d, q);
		// matches pop: full opacity, bolder + larger white labels, white highlight ring, thicker stroke
		nodeGroup.selectAll<SVGGElement, SimNode>('g.node').attr('opacity', (d) => (isMatch(d) ? 1 : 0.15));
		nodeGroup.selectAll<SVGCircleElement, SimNode>('g.node .main-circle').attr('stroke-width', (d) => (isMatch(d) ? 2.5 : 1.5));
		nodeGroup.selectAll<SVGCircleElement, SimNode>('g.node .highlight-ring')
			.attr('opacity', (d) => (isMatch(d) ? 0.9 : 0))
			.attr('stroke', (d) => (isMatch(d) ? '#ffffff' : d.communityColor))
			.attr('stroke-width', (d) => (isMatch(d) ? 2.5 : 2));
		labelGroup.selectAll<SVGTextElement, SimNode>('text')
			.attr('opacity', (d) => (isMatch(d) ? 1 : 0.1))
			.attr('fill', (d) => (isMatch(d) ? '#ffffff' : '#ccc'))
			.attr('font-size', (d) => (isMatch(d) ? '13px' : '11px'))
			.attr('font-weight', (d) => (isMatch(d) ? 'bold' : null));
		linkGroup.selectAll<SVGLineElement, SimLink>('line').attr('stroke-opacity',(d)=>{
			const s=nodeMap.get(linkNodeId(d.source)); const t=nodeMap.get(linkNodeId(d.target));
			if(!s||!t) return 0.05;
			return (isMatch(s)||isMatch(t)) ? (EDGE_OPACITIES[d.confidence ?? ''] ?? 0.3) : 0.05;
		});
	}

	$effect(() => { void query; if (nodeGroup) applySearch(query); });
	$effect(() => { if (data && svg) loadFromData(data); });

	onMount(() => { initSvg(); if (data) loadFromData(data); });
	onDestroy(() => { ro?.disconnect(); simulation?.stop(); svg?.remove(); });

	export function focusOnNode(id: string) {
		const d = nodeMap.get(id); if(!d || !svg || !zoom) return;
		const w = containerEl?.clientWidth || 800; const h = containerEl?.clientHeight || 600;
		const t = d3.zoomIdentity.translate(w/2,h/2).scale(1.5).translate(-d.x,-d.y);
		svg.transition().duration(600).call(zoom.transform, t);
	}
</script>

<div bind:this={containerEl} class="w-full h-[560px] rounded-xl overflow-hidden border border-surface-200 bg-[#0a0a0f] relative">
</div>
{#if tip}
	<div class="fixed bg-black/90 text-white text-xs p-2 rounded-lg shadow z-50 pointer-events-none max-w-[300px] border border-white/10" style="left:{tip.x}px;top:{tip.y}px;">
		<strong>{tip.label}</strong><br />
		<span style="color:#888;">{tip.type}</span>{#if tip.kind}<span style="color:#888;"> · {tip.kind}</span>{/if}<br />
		{#if tip.file}<span style="color:#666;font-size:11px;">{tip.file}{tip.line ? `:${tip.line}` : ''}</span><br />{/if}
		<span style="color:#666;">degree: {tip.degree} · community: {tip.community}</span>
	</div>
{/if}
