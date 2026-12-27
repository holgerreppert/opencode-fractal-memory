<script lang="ts">
	import { LEVEL_COLORS, TYPE_COLORS, TYPE_SHAPES, CUSTOM_TYPE_COLORS, CUSTOM_TYPE_SHAPES } from '$lib/visualize/type-maps';
	let { counts = null, overlay = false } = $props<{ counts?: Record<string, number> | null; overlay?: boolean }>();
	// derived from the SAME maps SceneController renders with — cannot drift from the scene
	const toHex = (n: number) => '#' + n.toString(16).padStart(6, '0');
	const LEVEL_ROWS = Object.entries(LEVEL_COLORS).map(([lvl, c]) => ({ lvl, color: toHex(c) }));
	const GLYPHS: Record<string, string> = { octahedron: '◆', dodecahedron: '⬢', tetrahedron: '▲', box: '■', icosahedron: '⬣', cylinder: '⬯', cone: '△', sphere: '●', torus: '◎', torusKnot: '◈' };
	// one row per (shape, color) pair — exactly how the scene groups node visuals
	const TYPE_ROWS = (() => {
		const groups: Record<string, { glyph: string; color: string; types: string[] }> = {};
		const add = (type: string, shape: string, color: number) => {
			const key = shape + '|' + color;
			const row = groups[key] ?? (groups[key] = { glyph: GLYPHS[shape] ?? '●', color: toHex(color), types: [] });
			row.types.push(type);
		};
		for (const [t, c] of Object.entries(TYPE_COLORS)) add(t, TYPE_SHAPES[t] ?? 'sphere', c);
		for (const [t, c] of Object.entries(CUSTOM_TYPE_COLORS)) add(t, CUSTOM_TYPE_SHAPES[t] ?? 'sphere', c);
		return Object.values(groups);
	})();
	let open = $state(false);
</script>
{#if overlay}
<div class="absolute top-3 right-3 z-10 bg-white/95 backdrop-blur border border-surface-200 p-2.5 rounded-xl shadow-xl max-w-[320px] text-surface-900">
	<div class="flex items-center gap-2">
		<button class="btn btn-sm preset-filled-primary-500 py-1 h-6 text-[10px]" onclick={() => (open = !open)} aria-expanded={open}>Legend {open ? '▾' : '▸'}</button>
		{#if !open}<span class="text-[11px] text-surface-600">Levels 0–5 · shapes · dot ◈</span>{/if}
	</div>
	{#if open}
		<div class="mt-2 pt-2 border-t border-surface-200 space-y-2">
			<div class="flex flex-wrap gap-1.5">{#each LEVEL_ROWS as { lvl, color } (lvl)}<span class="flex items-center gap-1 text-[11px]"><span class="size-2.5 rounded-full shrink-0" style="background:{color}"></span>L{lvl}</span>{/each}<span class="text-[10px] text-surface-500 ml-1">size = importance</span></div>
			<div class="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] leading-tight">{#each TYPE_ROWS as r (r.glyph + r.color)}<span class="flex items-center gap-1"><span class="text-[12px] shrink-0" style="color:{r.color}">{r.glyph}</span><span class="truncate" title="{r.types.join(', ')}">{r.types.join(', ')}</span></span>{/each}</div>
			<div class="text-[10px] text-surface-500">Edges: <span class="text-[#4a9eff]">● hub parent</span> · <span class="text-surface-600">● generic</span></div>
		</div>
	{/if}
</div>
{:else}
<div class="card preset-filled-surface-100 p-2 flex flex-wrap gap-2 items-center text-xs">
	<button class="btn btn-sm preset-tonal py-1 h-6 text-xs" onclick={() => (open = !open)} aria-expanded={open}>Legend {open ? '▾' : '▸'}</button>
	{#if !open}<span class="text-surface-600 text-[11px]">Levels 0–5 · shapes · dot ◈ — click ▸</span>
	{:else}
		<div class="w-full mt-1 pt-2 border-t border-surface-200 space-y-2">
			<div class="flex flex-wrap gap-1.5">{#each LEVEL_ROWS as { lvl, color } (lvl)}<span class="flex items-center gap-1 text-[11px]"><span class="size-2.5 rounded-full" style="background:{color}"></span>L{lvl}</span>{/each}</div>
			<div class="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">{#each TYPE_ROWS as r (r.glyph + r.color)}<span class="flex items-center gap-1"><span style="color:{r.color}">{r.glyph}</span>{r.types.join(', ')}</span>{/each}</div>
		</div>
	{/if}
</div>
{/if}
