import * as THREE from 'three';
import { Logger } from '$lib/api/logger';
import { loadBrainRegions } from './glb-loader';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { getBrainRegion } from './regions';
import { TYPE_SHAPES, TYPE_COLORS, LEVEL_COLORS, CUSTOM_TYPE_COLORS, CUSTOM_TYPE_SHAPES } from './type-maps';
import type { Node } from '$lib/stores/nodes.svelte';

// TYPE_REGION lives in ./regions.ts (shared with the nodes store's brain-lobe filter)
type DisposableMaterial = THREE.Material & { map?: { dispose(): void } | null };
type Renderable = THREE.Object3D & { geometry?: { dispose(): void } | undefined; material?: THREE.Material | THREE.Material[] | undefined };
function disposeMaterial(m: DisposableMaterial) {
	if (!m) return;
	if (m.map?.dispose) m.map.dispose();
	if (m.dispose) m.dispose();
}
function disposeObjectResources(obj: Renderable) {
	if (!obj) return;
	if (obj.geometry?.dispose) obj.geometry.dispose();
	if (Array.isArray(obj.material)) obj.material.forEach(disposeMaterial);
	else if (obj.material) disposeMaterial(obj.material);
}

const REGION_META: Record<string, { center: THREE.Vector3; label: string; color: number }> = {
	prefrontal: { center: new THREE.Vector3(-45, 55, -55), label: 'Prefrontal Cortex', color: 0x4a9eff },
	frontal: { center: new THREE.Vector3(0, 25, -80), label: 'Frontal Lobe', color: 0x38cc80 },
	parietal: { center: new THREE.Vector3(60, 15, 10), label: 'Parietal Lobe', color: 0xfb923c },
	temporal: { center: new THREE.Vector3(-55, -15, 55), label: 'Temporal Lobe', color: 0xa78bfa },
	occipital: { center: new THREE.Vector3(25, -5, 90), label: 'Occipital Lobe', color: 0x34d399 },
};

function fibonacciSphere(i: number, n: number, r: number, T = THREE) {
	if (n <= 1) return new T.Vector3(0, 0, 0);
	const ga = Math.PI * (3 - Math.sqrt(5));
	const y = 1 - (i / (n - 1)) * 2;
	const rad = Math.sqrt(1 - y * y);
	const th = ga * i;
	return new T.Vector3(rad * Math.cos(th) * r, y * r, rad * Math.sin(th) * r);
}
function computeShellRadii(counts: Record<number, number>) {
	const lv = Object.keys(counts).map(Number).sort((a, b) => a - b);
	if (!lv.length) return {} as Record<number, number>;
	const max = Math.max(...lv.map((l) => counts[l]));
	const base = Math.max(60, Math.sqrt(max) * 12);
	const out: Record<number, number> = {};
	lv.forEach((l, i) => (out[l] = base * (1 + i * 0.7)));
	return out;
}
function getNodeSize(n: Node) {
	return Math.max(3, Math.min(3 + (n.importance ?? 0.5) * 2 + Math.min((n.accessCount ?? 0) * 0.4, 8), 24));
}
function getGeometry(shape: string, size: number) {
	try {
		switch (shape) {
			case 'box': return new THREE.BoxGeometry(size * 1.5, size * 1.5, size * 1.5);
			case 'octahedron': return new THREE.OctahedronGeometry(size);
			case 'dodecahedron': return new THREE.DodecahedronGeometry(size);
			case 'icosahedron': return new THREE.IcosahedronGeometry(size);
			case 'tetrahedron': return new THREE.TetrahedronGeometry(size * 1.2);
			case 'cylinder': return new THREE.CylinderGeometry(size * 0.7, size * 0.7, size * 1.8, 12);
			case 'cone': return new THREE.ConeGeometry(size * 0.9, size * 1.8, 12);
			case 'torus': return new THREE.TorusGeometry(size * 0.7, size * 0.25, 10, 20);
			case 'torusKnot': return new THREE.TorusKnotGeometry(size * 0.6, size * 0.18, 64, 10);
			default: return new THREE.SphereGeometry(size, 16, 12);
		}
	} catch { return new THREE.SphereGeometry(size, 16, 12); }
}
function subdivideGeometry(geom: THREE.BufferGeometry): THREE.BufferGeometry {
	// 1× midpoint subdivision: each tri → 4 tris (midpoint per edge). 4× tris.
	const pos = geom.getAttribute('position') as THREE.BufferAttribute;
	const idx = geom.getIndex();
	if (!idx) return geom;
	const oldPos = pos.array as Float32Array;
	const oldIdx = idx.array as Uint16Array | Uint32Array;
	const newPos: number[] = Array.from(oldPos);
	const midCache = new Map<string, number>();
	function mid(a: number, b: number): number {
		const key = a < b ? `${a}_${b}` : `${b}_${a}`;
		if (midCache.has(key)) return midCache.get(key)!;
		const ia = a * 3, ib = b * 3;
		const mx = (oldPos[ia] + oldPos[ib]) * 0.5;
		const my = (oldPos[ia + 1] + oldPos[ib + 1]) * 0.5;
		const mz = (oldPos[ia + 2] + oldPos[ib + 2]) * 0.5;
		const v2 = newPos.length / 3;
		newPos.push(mx, my, mz);
		midCache.set(key, v2);
		return v2;
	}
	const newIdx: number[] = [];
	for (let i = 0; i < oldIdx.length; i += 3) {
		const a = oldIdx[i], b = oldIdx[i + 1], c = oldIdx[i + 2];
		const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
		newIdx.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca);
	}
	const out = new THREE.BufferGeometry();
	out.setAttribute('position', new THREE.BufferAttribute(new Float32Array(newPos), 3));
	const maxIdx = Math.max(...newIdx);
	out.setIndex(maxIdx > 65535 ? new THREE.BufferAttribute(new Uint32Array(newIdx), 1) : new THREE.BufferAttribute(new Uint16Array(newIdx), 1));
	return out;
}

function laplacianSmooth(geom: THREE.BufferGeometry, iterations = 2, lambda = 0.4): THREE.BufferGeometry {
	// Taubin-like Laplacian: each vert → lerp(old, avgNeighbor). Actually rounds the mesh.
	const pos = geom.getAttribute('position') as THREE.BufferAttribute;
	const idx = geom.getIndex();
	if (!idx) return geom;
	const count = pos.count;
	const idxArr = idx.array as Uint16Array | Uint32Array;
	for (let iter = 0; iter < iterations; iter++) {
		const neighbors: Map<number, number[]> = new Map();
		for (let i = 0; i < idxArr.length; i += 3) {
			const a = idxArr[i], b = idxArr[i + 1], c = idxArr[i + 2];
			if (!neighbors.has(a)) neighbors.set(a, []);
			if (!neighbors.has(b)) neighbors.set(b, []);
			if (!neighbors.has(c)) neighbors.set(c, []);
			neighbors.get(a)!.push(b, c);
			neighbors.get(b)!.push(a, c);
			neighbors.get(c)!.push(a, b);
		}
		const arr = pos.array as Float32Array;
		const next = new Float32Array(arr.length);
		for (let v = 0; v < count; v++) {
			const neigh = neighbors.get(v);
			if (!neigh || neigh.length === 0) { next[v * 3] = arr[v * 3]; next[v * 3 + 1] = arr[v * 3 + 1]; next[v * 3 + 2] = arr[v * 3 + 2]; continue; }
			let ax = 0, ay = 0, az = 0;
			for (const n of neigh) { ax += arr[n * 3]; ay += arr[n * 3 + 1]; az += arr[n * 3 + 2]; }
			ax /= neigh.length; ay /= neigh.length; az /= neigh.length;
			next[v * 3] = arr[v * 3] * (1 - lambda) + ax * lambda;
			next[v * 3 + 1] = arr[v * 3 + 1] * (1 - lambda) + ay * lambda;
			next[v * 3 + 2] = arr[v * 3 + 2] * (1 - lambda) + az * lambda;
		}
		for (let i = 0; i < arr.length; i++) arr[i] = next[i];
	}
	pos.needsUpdate = true;
	return geom;
}

function createTextSprite(text: string, color: number, big = false) {
	const canvas = document.createElement('canvas');
	const ctx = canvas.getContext('2d')!;
	canvas.width = big ? 512 : 256; canvas.height = big ? 128 : 64;
	ctx.fillStyle = 'rgba(0,0,0,0)'; ctx.fillRect(0, 0, canvas.width, canvas.height);
	ctx.font = big ? 'bold 36px Inter, sans-serif' : 'bold 24px Inter, sans-serif';
	ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
	const hex = '#' + color.toString(16).padStart(6, '0');
	ctx.shadowColor = hex; ctx.shadowBlur = 8; ctx.fillStyle = hex; ctx.fillText(text.slice(0, 32), canvas.width / 2, canvas.height / 2);
	const tex = new THREE.CanvasTexture(canvas); tex.needsUpdate = true;
	const mat = new THREE.SpriteMaterial({ map: tex, transparent: true });
	const sprite = new THREE.Sprite(mat);
	sprite.scale.set(big ? 60 : 30, big ? 15 : 8, 1);
	return sprite;
}

export class SceneController {
	scene = new THREE.Scene();
	camera: THREE.PerspectiveCamera;
	renderer: THREE.WebGLRenderer;
	group = new THREE.Group();
	nodeObjects: THREE.Object3D[] = [];
	edgeObjects: THREE.Line[] = [];
	regionObjects: THREE.Object3D[] = [];
	nodePositions = new Map<string, THREE.Vector3>();
	nodeVelocities = new Map<string, THREE.Vector3>();
	raycaster = new THREE.Raycaster();
	mouse = new THREE.Vector2();
	hovered: THREE.Mesh | null = null;
	selected: THREE.Mesh | null = null;
	spherical = { theta: 0, phi: Math.PI / 3, radius: 350 };
	target = new THREE.Vector3(0, 0, 0);
	// brain state — exact parity with app.js
	brainMeshGroup: THREE.Group | null = null;
	layoutMode: string = 'shell';
	shellRadii: Record<number, number> = {};
	_brainScale = 2.5;
	_brainNodeRegions = new Map<string, string>();
	_brainRegionCentroids: Record<string, THREE.Vector3> = {};
	_brainRegionLabels: Record<string, THREE.Sprite> = {};
	_brainLoaded = false;

	// wiring — set by VisualizeCanvas on mount (replaces the old window.showDetail /
	// window.filterEngine globals: they leaked after unmount, and filterEngine was
	// never set by the Svelte app at all, so lobe clicks silently no-opped)
	tooltipEl: HTMLElement | null = null;
	onSelect: ((node: Node) => void) | null = null;
	onRegionSelect: ((region: string) => void) | null = null;
	private _rafId = 0;
	private _disposed = false;
	private _handleKeydown = (e: KeyboardEvent) => this.onKeyDown(e);
	private _handleKeyup = (e: KeyboardEvent) => this.onKeyUp(e);
	private _handleResize = () => this.resize();

	// drag state — must mirror app.js _isDragging + hoveredNode guard + drag suppression
	_isDragging = false;
	_dragMoved = 0;
	_prevMouse = { x: 0, y: 0 };
	_lastMouseX = 0;
	_lastMouseY = 0;
	_edgeSeen = new Set<string>();
	_keys: Record<string, boolean> = { w: false, a: false, s: false, d: false, q: false, e: false };
	_moveSpeed = 2;

	constructor(private canvas: HTMLCanvasElement) {
		this.scene.background = new THREE.Color(0x0a0a0f);
		this.scene.fog = new THREE.FogExp2(0x0a0a0f, 0.0006);
		const r = canvas.getBoundingClientRect();
		this.camera = new THREE.PerspectiveCamera(60, r.width / r.height, 0.1, 2000);
		this.camera.position.set(0, 100, 300);
		this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
		this.renderer.setSize(r.width, r.height, false);
		this.renderer.setPixelRatio(window.devicePixelRatio);
		this.scene.add(this.group);
		this.addLights();
		this.bindEvents();
		this.animate();
	}

	async loadBrainMesh(): Promise<THREE.Group | null> {
		if (this.brainMeshGroup) return this.brainMeshGroup;
		// EXACT copy of app.js loadBrainMesh — uses custom GLBLoader, not THREE GLTFLoader
		const urls = ['/brain-atlas.glb', '/models/brain-atlas.glb', 'models/brain-atlas.glb'];
		for (const url of urls) {
			try {
				const regions = await loadBrainRegions(url);
				const group = new THREE.Group();
				for (const r of regions) {
					// 2× subdiv left edgy (flat midpoints). Now 1× subdiv + 3× Laplacian smooth → actually round.
					try {
						let g: THREE.BufferGeometry = r.geometry as THREE.BufferGeometry;
						g.deleteAttribute('normal');
						g = mergeVertices(g) as THREE.BufferGeometry;
						g = subdivideGeometry(g);
						g = laplacianSmooth(g, 3, 0.35);
						g.computeVertexNormals();
						r.geometry = g;
					} catch { r.geometry.computeVertexNormals(); }
					const mat = new THREE.MeshStandardMaterial({
						color: r.color, roughness: 0.65, metalness: 0.0, transparent: true, opacity: 0.14, depthWrite: false, side: THREE.DoubleSide, emissive: r.color, emissiveIntensity: 0.10, flatShading: false,
					});
					const mesh = new THREE.Mesh(r.geometry, mat);
					mesh.name = r.name;
					mesh.userData.brainRegion = r.name;
					group.add(mesh);
				}
				this.brainMeshGroup = group;
				Logger.debug('[scene] brain GLB loaded', url, group.children.length);
				return group;
			} catch (e) {
				Logger.warn('[scene] brain load failed', url, String(e).slice(0, 80));
			}
		}
		Logger.warn('[brain] Failed to load brain mesh: all urls failed');
		return null;
	}

	addLights() {
		this.scene.add(new THREE.AmbientLight(0x8888cc, 0.8));
		this.scene.add(new THREE.HemisphereLight(0x87ceeb, 0x3a3a5a, 0.6));
		const l1 = new THREE.DirectionalLight(0xffffff, 1.0); l1.position.set(200, 300, 200); this.scene.add(l1);
		const l2 = new THREE.DirectionalLight(0x4a9eff, 0.5); l2.position.set(-200, -100, -200); this.scene.add(l2);
		const l3 = new THREE.DirectionalLight(0xff8844, 0.3); l3.position.set(-100, 50, 300); this.scene.add(l3);
	}

	bindEvents() {
		const el = this.renderer.domElement;
		// EXACT copy of app.js _bindEvents — no extra _dragMoved guard
		el.addEventListener('mousedown', (e) => {
			if ((e as MouseEvent).button === 0 && !this.hovered) {
				this._isDragging = true;
				this._prevMouse = { x: (e as MouseEvent).clientX, y: (e as MouseEvent).clientY };
			}
		});
		el.addEventListener('mousemove', (e) => {
			if (this._isDragging) {
				const dx = (e as MouseEvent).clientX - this._prevMouse.x;
				const dy = (e as MouseEvent).clientY - this._prevMouse.y;
				this.spherical.theta -= dx * 0.005;
				this.spherical.phi = Math.max(0.1, Math.min(Math.PI - 0.1, this.spherical.phi + dy * 0.005));
				this._prevMouse = { x: (e as MouseEvent).clientX, y: (e as MouseEvent).clientY };
				this.updateCamera();
			}
		});
		el.addEventListener('mouseup', () => { this._isDragging = false; });
		el.addEventListener('mouseleave', () => { this._isDragging = false; });
		el.addEventListener('wheel', (e) => {
			this.spherical.radius *= (e as WheelEvent).deltaY > 0 ? 1.1 : 0.9;
			this.spherical.radius = Math.max(10, Math.min(1000, this.spherical.radius));
			this.updateCamera();
		});
		el.addEventListener('mousemove', (e) => this.onMouseMove(e as MouseEvent));
		el.addEventListener('click', (e) => this.onClick(e as MouseEvent));
		// window listeners are removed in dispose(); canvas listeners die with the element
		window.addEventListener('keydown', this._handleKeydown);
		window.addEventListener('keyup', this._handleKeyup);
		window.addEventListener('resize', this._handleResize);
	}

	onKeyDown(e: KeyboardEvent) {
		if ((e.target as HTMLElement)?.tagName === 'INPUT' || (e.target as HTMLElement)?.tagName === 'TEXTAREA' || (e.target as HTMLElement)?.tagName === 'SELECT') return;
		switch (e.code) { case 'KeyW': case 'KeyA': case 'KeyS': case 'KeyD': case 'KeyQ': case 'KeyE': e.preventDefault(); this._keys[e.code.slice(3).toLowerCase()] = true; break; }
	}
	onKeyUp(e: KeyboardEvent) {
		switch (e.code) { case 'KeyW': case 'KeyA': case 'KeyS': case 'KeyD': case 'KeyQ': case 'KeyE': this._keys[e.code.slice(3).toLowerCase()] = false; break; }
	}
	updateMovement() {
		if (!this._keys.w && !this._keys.a && !this._keys.s && !this._keys.d && !this._keys.q && !this._keys.e) return;
		const forward = new THREE.Vector3().subVectors(this.target, this.camera.position); forward.y = 0;
		if (forward.lengthSq() < 0.001) forward.set(0, 0, -1); else forward.normalize();
		const right = new THREE.Vector3().crossVectors(forward, this.camera.up).normalize();
		const move = new THREE.Vector3(); const s = this._moveSpeed;
		if (this._keys.w) move.add(forward.clone().multiplyScalar(s));
		if (this._keys.s) move.sub(forward.clone().multiplyScalar(s));
		if (this._keys.a) move.sub(right.clone().multiplyScalar(s));
		if (this._keys.d) move.add(right.clone().multiplyScalar(s));
		if (this._keys.q) move.y -= s; if (this._keys.e) move.y += s;
		this.target.add(move); this.updateCamera();
	}

	updateCamera() {
		const s = this.spherical, t = this.target;
		this.camera.position.set(t.x + s.radius * Math.sin(s.phi) * Math.cos(s.theta), t.y + s.radius * Math.cos(s.phi), t.z + s.radius * Math.sin(s.phi) * Math.sin(s.theta));
		this.camera.lookAt(t);
	}

	onMouseMove(e: MouseEvent) {
		const rect = this.renderer.domElement.getBoundingClientRect();
		this._lastMouseX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
		this._lastMouseY = -((e.clientY - rect.top) / rect.height) * 2 + 1;
		this.mouse.x = this._lastMouseX; this.mouse.y = this._lastMouseY;
		this.raycaster.setFromCamera(this.mouse, this.camera);
		const meshes = this.nodeObjects.filter((o): o is THREE.Mesh => o instanceof THREE.Mesh);
		const hits = this.raycaster.intersectObjects(meshes);
		const tip = this.tooltipEl ?? document.getElementById('tooltip');
		let brainHit: THREE.Object3D | null = null;
		if (this.brainMeshGroup && this.layoutMode === 'brain') {
			const brainMeshes: THREE.Mesh[] = []; this.brainMeshGroup.traverse((c) => { if (c instanceof THREE.Mesh) brainMeshes.push(c); });
			const bh = this.raycaster.intersectObjects(brainMeshes); if (bh.length > 0) brainHit = bh[0].object;
		}
		if (hits.length > 0) {
			const obj = hits[0].object as THREE.Mesh;
			const nd: Node = obj.userData.nodeData;
			if (this.hovered !== obj) {
				if (this.hovered && this.hovered !== this.selected) (this.hovered.material as THREE.MeshPhongMaterial).emissiveIntensity = 0.2;
				this.hovered = obj; if (obj !== this.selected) (obj.material as THREE.MeshPhongMaterial).emissiveIntensity = 0.5;
			}
			if (tip) {
				tip.style.display = 'block'; tip.style.left = e.clientX + 15 + 'px'; tip.style.top = e.clientY + 15 + 'px';
				// textContent, not innerHTML — labels are user content (XSS sink)
				tip.replaceChildren();
				const strong = document.createElement('strong'); strong.textContent = nd.label || 'Unnamed';
				tip.appendChild(strong); tip.appendChild(document.createElement('br'));
				tip.appendChild(document.createTextNode(`Level: ${nd.level} | Importance: ${nd.importance}`));
			}
		} else if (brainHit) {
			const regionName = brainHit.userData.brainRegion || brainHit.name;
			if (this.hovered && this.hovered !== this.selected) (this.hovered.material as THREE.MeshPhongMaterial).emissiveIntensity = 0.2;
			this.hovered = null;
			if (tip) {
				tip.style.display = 'block'; tip.style.left = e.clientX + 15 + 'px'; tip.style.top = e.clientY + 15 + 'px';
				tip.replaceChildren();
				const strong = document.createElement('strong'); strong.textContent = regionName;
				tip.appendChild(strong); tip.appendChild(document.createElement('br'));
				const em = document.createElement('em'); em.textContent = 'Click to filter nodes';
				tip.appendChild(em);
			}
		} else {
			if (this.hovered && this.hovered !== this.selected) (this.hovered.material as THREE.MeshPhongMaterial).emissiveIntensity = 0.2;
			this.hovered = null; if (tip) tip.style.display = 'none';
		}
	}

	onClick(event: MouseEvent) {
		if (this.hovered) {
			this.selected = this.hovered; this.highlight(); this.onSelect?.(this.hovered.userData.nodeData);
			return;
		}
		if (this.brainMeshGroup && this.layoutMode === 'brain') {
			const rect = this.renderer.domElement.getBoundingClientRect();
			this.mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
			this.mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
			this.raycaster.setFromCamera(this.mouse, this.camera);
			const brainMeshes: THREE.Mesh[] = []; this.brainMeshGroup.traverse((c) => { if (c instanceof THREE.Mesh) brainMeshes.push(c); });
			const hits = this.raycaster.intersectObjects(brainMeshes);
			if (hits.length > 0) {
				const region = hits[0].object.userData.brainRegion || hits[0].object.name;
				// lobe click → Svelte side filters via nodesStore (replaces dead window.filterEngine path)
				this.onRegionSelect?.(region);
			}
		}
	}

	highlight() {
		this.nodeObjects.forEach((o) => {
			if (o instanceof THREE.Mesh && o.userData.nodeData) {
				if (o === this.selected) (o.material as THREE.MeshPhongMaterial).emissiveIntensity = 0.8; else if (o !== this.hovered) (o.material as THREE.MeshPhongMaterial).emissiveIntensity = 0.2;
			}
		});
	}

	clear() {
		this.nodeObjects.forEach((o) => { this.scene.remove(o); disposeObjectResources(o); });
		this.edgeObjects.forEach((o) => { this.scene.remove(o); disposeObjectResources(o); });
		this.regionObjects.forEach((o) => { this.scene.remove(o); disposeObjectResources(o); });
		if (this.brainMeshGroup) this.scene.remove(this.brainMeshGroup);
		this.nodeObjects = []; this.edgeObjects = []; this.regionObjects = [];
		this.nodePositions.clear(); this.nodeVelocities.clear();
		// keep brainMeshGroup cached for reuse like original (not nulled) — its GPU
		// resources are disposed only in dispose() below
	}

	buildFromData(data: Node[], mode = 'shell') {
		this._edgeSeen = new Set<string>();
		this.clear();
		this.layoutMode = mode;
		if (!data.length) { Logger.debug('[scene] no data'); return; }
		if (mode === 'hub') this.computeHubLayout(data);
		else if (mode === 'shell') this.computeShell(data);
		else if (mode === 'type-cluster') this.computeTypeCluster(data);
		else if (mode === 'brain') this.showBrainLayout(data);
		else this.computeForce(data);
		this.createMeshes(data);
		// always render parentIds edges — hub connections + general
		this.buildParentEdges(data);
		Logger.debug('[scene] built', data.length, 'mode', mode, 'edges', this.edgeObjects.length);
	}

	computeShell(data: Node[]) {
		const levelGroups: Record<number, Node[]> = {}; const levelCounts: Record<number, number> = {};
		for (const n of data) { if (!n) continue; const lvl = n.level ?? 3; (levelGroups[lvl] ??= []).push(n); levelCounts[lvl] = (levelCounts[lvl] ?? 0) + 1; }
		const radii = computeShellRadii(levelCounts); this.shellRadii = radii;
		const counters: Record<number, number> = {};
		for (const n of data) { if (!n) continue; const lvl = n.level ?? 3; const count = levelCounts[lvl]; const idx = counters[lvl] ?? 0; counters[lvl] = idx + 1; const r = radii[lvl] ?? 120; this.nodePositions.set(n.id, fibonacciSphere(idx, count, r, THREE)); this.nodeVelocities.set(n.id, new THREE.Vector3(0, 0, 0)); }
	}

	computeTypeCluster(data: Node[]) {
		const byType: Record<string, Node[]> = {}; for (const n of data) { const t = n.type || 'unknown'; (byType[t] ??= []).push(n); }
		const types = Object.keys(byType); const centers: Record<string, THREE.Vector3> = {};
		types.forEach((t, i) => (centers[t] = fibonacciSphere(i, types.length, 180, THREE)));
		for (const t of types) {
			const list = byType[t]; const c = centers[t];
			const byLv: Record<number, Node[]> = {}; const cnts: Record<number, number> = {};
			for (const n of list) { const l = n.level ?? 3; (byLv[l] ??= []).push(n); cnts[l] = (cnts[l] ?? 0) + 1; }
			const sorted = Object.keys(cnts).map(Number).sort((a, b) => a - b);
			const maxCount = sorted.length ? Math.max(...sorted.map((l) => cnts[l])) : 1;
			const baseR = Math.max(12, Math.sqrt(maxCount) * 5);
			sorted.forEach((lvl, i) => {
				const lvlNodes = byLv[lvl]; const count = cnts[lvl]; const r = baseR + i * 6;
				lvlNodes.forEach((node, idx) => { const local = fibonacciSphere(idx, count, r, THREE); this.nodePositions.set(node.id, new THREE.Vector3().copy(c).add(local)); this.nodeVelocities.set(node.id, new THREE.Vector3(0, 0, 0)); });
			});
		}
		this.shellRadii = {};
	}

	computeForce(data: Node[]) {
		data.forEach((n, i) => { this.nodePositions.set(n.id, fibonacciSphere(i, data.length, 80, THREE)); this.nodeVelocities.set(n.id, new THREE.Vector3(0, 0, 0)); });
	}

	// hub — crystal-clear fine-grained network: hub center → L1 arch/convention ring → L2 leaves per-parent clusters + others on outer shell
	computeHubLayout(data: Node[]) {
		const hub = data.find((n) => n.label === 'fact:opencode-fractal-memory-hub') || data.find((n) => n.label?.includes('fractal-memory-hub'));
		if (!hub) { this.computeShell(data); return; }
		const children = data.filter((n) => {
			const pids:string[] = n.parentIds ?? n.parent_ids ?? [];
			return pids.includes(hub.id) || pids.includes(hub.label);
		});
		const childIds = new Set(children.map((c) => c.id));
		const childLabels = new Set(children.map((c) => c.label));
		const leaves = data.filter((n) => {
			if (n.id === hub.id || childIds.has(n.id)) return false;
			const pids:string[] = n.parentIds ?? n.parent_ids ?? [];
			return pids.some((pid:string) => childIds.has(pid) || childLabels.has(pid));
		});
		// hub at origin — hub-filtered view: ONLY hub → L1 → L2 (no others, per user)
		this.nodePositions.set(hub.id, new THREE.Vector3(0, 0, 0)); this.nodeVelocities.set(hub.id, new THREE.Vector3(0,0,0));
		// L1 ring around hub — radius 95
		children.forEach((c, i) => {
			const p = fibonacciSphere(i, children.length || 1, 95, THREE);
			this.nodePositions.set(c.id, p); this.nodeVelocities.set(c.id, new THREE.Vector3(0,0,0));
		});
		// L2 leaves clustered around their L1 parent (radius 28, fibonacci per parent)
		const leavesByParent: Record<string, Node[]> = {};
		for (const l of leaves) {
			const pids:string[] = l.parentIds ?? l.parent_ids ?? [];
			const parentId = children.find((c) => pids.includes(c.id) || pids.includes(c.label))?.id || children[0]?.id;
			if (!parentId) continue;
			(leavesByParent[parentId] ??= []).push(l);
		}
		for (const [pid, list] of Object.entries(leavesByParent)) {
			const center = this.nodePositions.get(pid) ?? new THREE.Vector3(0,0,0);
			list.forEach((l, i) => {
				const local = fibonacciSphere(i, list.length || 1, 28, THREE);
				const pos = new THREE.Vector3().copy(center).add(local);
				const dir = pos.clone().normalize().multiplyScalar(2);
				pos.add(dir);
				this.nodePositions.set(l.id, pos); this.nodeVelocities.set(l.id, new THREE.Vector3(0,0,0));
			});
		}
		this.shellRadii = {};
		Logger.debug('[scene] hub layout (filtered)', { hub: hub.label, children: children.length, leaves: leaves.length });
	}

	// synthetic edges from parentIds — always shown (hub + general connections)
	buildParentEdges(data: Node[]) {
		const idSet = new Set(data.map((n)=>n.id));
		const labelToId = new Map(data.map((n)=> [n.label, n.id] as const));
		let added = 0;
		for (const n of data) {
			const pids:string[] = n.parentIds ?? n.parent_ids ?? [];
			for (const pid of pids) {
				const src = labelToId.get(pid) ?? pid;
				if (!idSet.has(src) || src === n.id) continue;
				const sp = this.nodePositions.get(src), tp = this.nodePositions.get(n.id);
				if (!sp || !tp) continue;
				// avoid duplicating if buildEdges already added this pair
				const key = `${src}->${n.id}`;
				if (this._edgeSeen.has(key)) continue;
				const g = new THREE.BufferGeometry().setFromPoints([sp.clone(), tp.clone()]);
				const isHubEdge = src === data.find((x)=>x.label==='fact:opencode-fractal-memory-hub')?.id || pid === 'fact:opencode-fractal-memory-hub';
				const m = new THREE.LineBasicMaterial({ color: isHubEdge ? 0x4a9eff : 0x888888, transparent: true, opacity: isHubEdge ? 0.85 : 0.28 });
				const line = new THREE.Line(g, m); line.userData = { source: src, target: n.id, edgeType: 'parent' };
				this.scene.add(line); this.edgeObjects.push(line); added++;
				this._edgeSeen.add(key);
			}
		}
		if (added) Logger.debug('[scene] parent edges', added);
	}

	// EXACT 1:1 from app.js _showBrainLayout — nodes INSIDE lobes, not shells
	showBrainLayout(data: Node[]) {
		const regionNodes: Record<string, Node[]> = {};
		for (const node of data) { if (!node) continue; const r = getBrainRegion(node); (regionNodes[r] ??= []).push(node); }
		const scale = 2.5;
		this._brainScale = scale;
		this._brainNodeRegions = new Map();
		this._brainRegionCentroids = {};
		this._brainRegionLabels = {};
		for (const [region, nodes] of Object.entries(regionNodes)) {
			const info = REGION_META[region] || REGION_META.frontal;
			const center = info.center.clone().multiplyScalar(scale);
			this._brainRegionCentroids[region] = center;
			const count = nodes.length;
			const radius = Math.max(15, Math.sqrt(count) * 6);
			const label = createTextSprite(info.label, info.color, true);
			label.position.set(center.x, center.y + 50, center.z);
			this.scene.add(label); this.regionObjects.push(label); this._brainRegionLabels[region] = label;
			nodes.forEach((node, idx) => {
				this._brainNodeRegions.set(node.id, region);
				const localPos = fibonacciSphere(idx, count, radius, THREE);
				const pos = new THREE.Vector3().copy(center).add(localPos);
				this.nodePositions.set(node.id, pos);
				this.nodeVelocities.set(node.id, new THREE.Vector3(0, 0, 0));
			});
		}
		// Load brain mesh as transparent overlay, then reposition nodes to actual centroids — EXACT original
		this.loadBrainMesh().then((group) => {
			if (!group || this.layoutMode !== 'brain') return;
			group.scale.set(scale, scale, scale);
			this.scene.add(group); this.brainMeshGroup = group;
			const actualCentroids: Record<string, THREE.Vector3> = {};
			for (const child of group.children) {
				if (!(child instanceof THREE.Mesh)) continue; const posAttr = child.geometry.attributes.position; if (!posAttr) continue;
				const vc = new THREE.Vector3(); for (let i = 0; i < posAttr.count; i++) { vc.x += posAttr.getX(i); vc.y += posAttr.getY(i); vc.z += posAttr.getZ(i); } vc.divideScalar(posAttr.count); vc.multiplyScalar(scale); actualCentroids[child.name] = vc;
			}
			const updatedPositions = new Map<string, THREE.Vector3>();
			for (const obj of this.nodeObjects) {
				const nodeId = obj.userData.nodeId as string | undefined; if (!nodeId) continue;
				const region = this._brainNodeRegions.get(nodeId); if (!region) continue;
				const actual = actualCentroids[region]; const hardcoded = this._brainRegionCentroids[region]; if (!actual || !hardcoded) continue;
				let newPos: THREE.Vector3 | undefined;
				if (obj instanceof THREE.Mesh) {
					const offset = obj.position.clone().sub(hardcoded); if (offset.length() > 80) offset.setLength(80); newPos = actual.clone().add(offset); obj.position.copy(newPos);
				} else if (obj instanceof THREE.Sprite) {
					const meshPos = updatedPositions.get(nodeId) || this.nodePositions.get(nodeId); if (meshPos) { const size = getNodeSize(obj.userData.nodeData); newPos = meshPos.clone(); newPos.y += size + 5; obj.position.copy(newPos); } continue;
				} else continue;
				if (newPos) updatedPositions.set(nodeId, newPos);
			}
			for (const [id, pos] of updatedPositions) this.nodePositions.set(id, pos);
			// 5 push-apart passes within each region — exact
			for (let pass = 0; pass < 5; pass++) {
				for (const region of Object.keys(actualCentroids)) {
					const ids: string[] = []; for (const [id, r] of this._brainNodeRegions) if (r === region) ids.push(id);
					for (let i = 0; i < ids.length; i++) {
						const pi = this.nodePositions.get(ids[i]); if (!pi) continue;
						for (let j = i + 1; j < ids.length; j++) {
							const pj = this.nodePositions.get(ids[j]); if (!pj) continue;
							const dx = pi.x - pj.x, dy = pi.y - pj.y, dz = pi.z - pj.z; const distSq = dx * dx + dy * dy + dz * dz; const minDist = 20;
							if (distSq < minDist * minDist && distSq > 0.01) { const dist = Math.sqrt(distSq); const push = (minDist - dist) * 0.4; const nx = dx / dist, ny = dy / dist, nz = dz / dist; pi.x += nx * push; pi.y += ny * push; pi.z += nz * push; pj.x -= nx * push; pj.y -= ny * push; pj.z -= nz * push; }
						}
					}
				}
			}
			for (const obj of this.nodeObjects) {
				const nodeId = obj.userData.nodeId as string | undefined; if (!nodeId) continue; const pos = this.nodePositions.get(nodeId); if (!pos) continue;
				if (obj instanceof THREE.Mesh) obj.position.copy(pos); else if (obj instanceof THREE.Sprite) { const size = getNodeSize(obj.userData.nodeData); obj.position.set(pos.x, pos.y + size + 5, pos.z); }
			}
			for (const [region, label] of Object.entries(this._brainRegionLabels)) { const actual = actualCentroids[region]; if (actual) label.position.set(actual.x, actual.y + 50, actual.z); }
			this.syncEdges();
			this.spherical.radius = 250; this.target.set(0, 0, 0); this.updateCamera();
		});
		this.shellRadii = {};
	}

	createMeshes(data: Node[]) {
		for (const n of data) {
			const pos = this.nodePositions.get(n.id); if (!pos) continue;
			const size = getNodeSize(n);
			const customType = typeof n.metadata?.customType === 'string' ? n.metadata.customType : undefined;
			let color: number, shape: string;
			if (customType && CUSTOM_TYPE_COLORS[customType]) { color = CUSTOM_TYPE_COLORS[customType]; shape = CUSTOM_TYPE_SHAPES[customType] ?? 'sphere'; }
			else if (n.type && TYPE_COLORS[n.type]) { color = TYPE_COLORS[n.type]; shape = TYPE_SHAPES[n.type] ?? 'sphere'; }
			else { color = (n.level === undefined ? undefined : LEVEL_COLORS[n.level]) ?? 0x888888; shape = (n.type ? TYPE_SHAPES[n.type] : undefined) ?? 'sphere'; }
			const geometry = getGeometry(shape, size);
			const material = new THREE.MeshPhongMaterial({ color, emissive: color, emissiveIntensity: 0.5, transparent: true, opacity: 0.95 });
			const mesh = new THREE.Mesh(geometry, material);
			mesh.position.copy(pos); mesh.userData = { nodeId: n.id, nodeData: n };
			this.scene.add(mesh); this.nodeObjects.push(mesh);
			const label = createTextSprite(n.label || n.id.slice(0, 8), color);
			label.position.copy(pos); label.position.y += size + 5; label.userData = { nodeId: n.id, nodeData: n };
			this.scene.add(label); this.nodeObjects.push(label);
		}
	}

	buildEdges(links: Array<{ source: string; target: string; type?: string }>) {
		const seen = new Set<string>();
		for (const l of links) {
			const k = `${l.source}-${l.target}`; if (seen.has(k)) continue; seen.add(k);
			const sp = this.nodePositions.get(l.source), tp = this.nodePositions.get(l.target); if (!sp || !tp) continue;
			const g = new THREE.BufferGeometry().setFromPoints([sp, tp]);
			const m = new THREE.LineBasicMaterial({ color: l.type === 'parent' ? 0x4a9eff : 0x666666, transparent: true, opacity: l.type === 'parent' ? 0.4 : 0.2 });
			const line = new THREE.Line(g, m); line.userData = { source: l.source, target: l.target, edgeType: l.type };
			this.scene.add(line); this.edgeObjects.push(line);
		}
	}

	syncEdges() {
		this.edgeObjects.forEach((line) => {
			const s = this.nodePositions.get(line.userData.source); const t = this.nodePositions.get(line.userData.target);
			if (s && t) { const attr = line.geometry.attributes.position as THREE.BufferAttribute; const arr = attr.array; arr[0] = s.x; arr[1] = s.y; arr[2] = s.z; arr[3] = t.x; arr[4] = t.y; arr[5] = t.z; attr.needsUpdate = true; }
		});
	}

	animate = () => {
		if (this._disposed) return;
		this._rafId = requestAnimationFrame(this.animate);
		this.updateMovement();
		this.nodeObjects.forEach((o) => { if (o instanceof THREE.Mesh) { o.rotation.y += 0.002; o.rotation.x += 0.001; } });
		this.renderer.render(this.scene, this.camera);
	};

	resize() {
		const r = this.canvas.getBoundingClientRect(); this.camera.aspect = r.width / r.height; this.camera.updateProjectionMatrix(); this.renderer.setSize(r.width, r.height, false);
	}

	dispose() {
		if (this._disposed) return;
		this._disposed = true;
		cancelAnimationFrame(this._rafId);
		window.removeEventListener('keydown', this._handleKeydown);
		window.removeEventListener('keyup', this._handleKeyup);
		window.removeEventListener('resize', this._handleResize);
		this.renderer.dispose();
		if (this.brainMeshGroup) {
			this.brainMeshGroup.traverse((o) => disposeObjectResources(o));
			this.brainMeshGroup = null;
		}
	}
}
