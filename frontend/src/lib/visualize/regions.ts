// Brain-lobe mapping shared by SceneController (node layout) and the nodes store
// (brain-lobe click filter). Pure TS — deliberately free of three.js imports so the
// store can use it without pulling THREE into the main bundle.
//
// Region assignment was an exact copy from management/public/app.js:688 (Alpine UI,
// deleted 2026-10-01).

export const TYPE_REGION: Record<string, string> = {
	skill: 'prefrontal', playbook: 'prefrontal', rule: 'prefrontal', howto: 'prefrontal', bug: 'prefrontal', fix: 'prefrontal',
	fact: 'occipital', concept: 'occipital', knowledge: 'occipital', research: 'occipital',
	lesson: 'temporal', improvement: 'temporal', review: 'temporal', event: 'temporal', session: 'temporal', episode: 'temporal',
	decision: 'frontal', architecture: 'frontal', convention: 'frontal', preference: 'frontal', plan: 'frontal', task: 'frontal',
	summary: 'parietal', core: 'parietal',
};

/** Region a node is placed in — supertype wins, unknown types default to 'frontal'. */
export function getBrainRegion(node: { type?: string; supertype?: string }): string {
	const s = node.supertype;
	if (s && TYPE_REGION[s]) return TYPE_REGION[s];
	return TYPE_REGION[node.type || 'unknown'] || 'frontal';
}

// Known lobe ids — what SceneController's GLB meshes report as userData.brainRegion.
const REGION_SET = new Set(Object.values(TYPE_REGION));
export function isBrainRegion(r: string): boolean {
	return REGION_SET.has(r);
}
