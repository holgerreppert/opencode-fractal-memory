// Type → shape/color maps shared by BOTH sides of the management app:
//   - frontend visualize (3D scene rendering, shape filters, legend)
//   - backend stats (`resolveNodeShape` → computeStats `nodesPerShape`)
// SINGLE SOURCE: the backend copy in src/management/helpers.ts had drifted
// from the client map (plan torus-vs-cylinder, event/bug/fix box-vs-
// tetrahedron, workflow/dot missing) — merged into this file 2026-12-27.
// Keep it dependency-free: it is imported by bun (backend) and Vite (frontend).

export const TYPE_SHAPES: Record<string, string> = {
	fact: 'octahedron', concept: 'octahedron', knowledge: 'octahedron', research: 'octahedron',
	core: 'dodecahedron', summary: 'octahedron', decision: 'dodecahedron', lesson: 'dodecahedron', review: 'tetrahedron',
	architecture: 'box', convention: 'box', rule: 'icosahedron', skill: 'icosahedron', plan: 'cylinder', workflow: 'cone',
	note: 'sphere', task: 'sphere', session: 'sphere', preference: 'sphere', improvement: 'cylinder', howto: 'cylinder',
	exploration: 'cylinder', 'debug-investigation': 'cylinder', event: 'tetrahedron', episode: 'tetrahedron', bug: 'tetrahedron', fix: 'tetrahedron',
	playbook: 'torus', playbook_version: 'torus', dot: 'torusKnot', unknown: 'sphere',
};

export const TYPE_COLORS: Record<string, number> = {
	fact: 0x34d399, concept: 0x34d399, knowledge: 0x34d399, research: 0x34d399, summary: 0x34d399,
	core: 0xfbbf24, decision: 0xfb923c, lesson: 0xa78bfa, review: 0xc4b5fd,
	architecture: 0x4a9eff, convention: 0x4a9eff, rule: 0xf472b6, skill: 0xf472b6, plan: 0x60a5fa, workflow: 0x22d3ee,
	note: 0x9ca3af, task: 0x9ca3af, session: 0x9ca3af, preference: 0xf472b6, improvement: 0x34d399, howto: 0x34d399,
	exploration: 0x06b6d4, 'debug-investigation': 0x06b6d4, event: 0xff6b6b, episode: 0xff6b6b, bug: 0xff6b6b, fix: 0x34d399,
	playbook: 0xff8c00, playbook_version: 0xff8c00, dot: 0x06b6d4,
};

/** Level → color (numeric, for three.js materials). */
export const LEVEL_COLORS: Record<number, number> = { 0: 0x4a9eff, 1: 0x34d399, 2: 0xfb923c, 3: 0xa78bfa, 4: 0xf472b6, 5: 0xfbbf24 };

/** metadata.customType overrides — win over type maps in both scene and shape filter. */
export const CUSTOM_TYPE_COLORS: Record<string, number> = { 'middle-term': 0xff6b6b };
export const CUSTOM_TYPE_SHAPES: Record<string, string> = { 'middle-term': 'torus' };
