import type { Node } from '$lib/stores/nodes.svelte';

export function hubSubgraph(all: Node[]): Node[] {
	const hub =
		all.find((n) => n.label === 'fact:opencode-fractal-memory-hub') ||
		all.find((n) => n.label?.includes('fractal-memory-hub'));
	if (!hub) return all;
	const children = all.filter((n) => {
		const pids: string[] = n.parentIds ?? n.parent_ids ?? [];
		return pids.includes(hub.id) || pids.includes(hub.label);
	});
	const childIds = new Set(children.map((c) => c.id));
	const childLabels = new Set(children.map((c) => c.label));
	const leaves = all.filter((n) => {
		if (n.id === hub.id || childIds.has(n.id)) return false;
		const pids: string[] = n.parentIds ?? n.parent_ids ?? [];
		return pids.some((pid) => childIds.has(pid) || childLabels.has(pid));
	});
	return [hub, ...children, ...leaves];
}
