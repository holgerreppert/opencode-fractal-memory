<script lang="ts">
	import { api } from '$lib/api/accessapi';
	import { Logger } from '$lib/api/logger';
	import { onMount } from 'svelte';

	interface SkillNode {
		id: string;
		label: string;
		content: string;
		summary?: string;
		importance?: number;
		accessCount?: number;
		createdAt?: string;
		updatedAt?: string;
	}

	let skills = $state<SkillNode[]>([]);
	let filtered = $state<SkillNode[]>([]);
	let loading = $state(true);
	let error = $state('');
	let query = $state('');
	let selected = $state<SkillNode | null>(null);
	let editing = $state(false);
	let creating = $state(false);
	let editLabel = $state('');
	let editContent = $state('');
	let editSummary = $state('');
	let editKeywords = $state('');
	let editImportance = $state(0.6);
	let saveMsg = $state('');
	let searchTimer: ReturnType<typeof setTimeout> | null = null;

	onMount(() => loadSkills());

	async function loadSkills() {
		loading = true;
		error = '';
		try {
			skills = await api.skills() as SkillNode[];
			filtered = skills;
			Logger.debug('[skills] loaded', skills.length);
		} catch (e) {
			error = String((e as Error)?.message ?? e);
			Logger.warn('[skills] load failed', e);
		} finally {
			loading = false;
		}
	}

	function onSearchInput() {
		if (searchTimer) clearTimeout(searchTimer);
		searchTimer = setTimeout(() => {
			const q = query.trim().toLowerCase();
			if (!q) {
				filtered = skills;
			} else {
				filtered = skills.filter(
					(s) =>
						s.label.toLowerCase().includes(q) ||
						(s.summary ?? '').toLowerCase().includes(q) ||
						s.content.toLowerCase().includes(q)
				);
			}
		}, 200);
	}

	function selectSkill(s: SkillNode) {
		selected = s;
		editing = false;
		creating = false;
	}

	function startEdit(s: SkillNode) {
		selected = s;
		editing = true;
		creating = false;
		editLabel = s.label;
		editContent = s.content;
		editSummary = s.summary ?? '';
		editKeywords = '';
		editImportance = s.importance ?? 0.6;
		saveMsg = '';
	}

	function startCreate() {
		selected = null;
		editing = false;
		creating = true;
		editLabel = '';
		editContent = '';
		editSummary = '';
		editKeywords = '';
		editImportance = 0.6;
		saveMsg = '';
	}

	async function save() {
		saveMsg = '';
		try {
			if (creating) {
				const res = await api.skillCreate({
					label: editLabel,
					content: editContent,
					summary: editSummary || undefined,
					keywords: editKeywords || undefined,
					importance: editImportance,
				});
				saveMsg = 'Created!';
				creating = false;
				await loadSkills();
				const node = res.node as SkillNode;
				if (node) selectSkill(node);
			} else if (editing && selected) {
				await api.skillUpdate(selected.id, {
					content: editContent,
					summary: editSummary || undefined,
					keywords: editKeywords || undefined,
					importance: editImportance,
				});
				saveMsg = 'Saved!';
				editing = false;
				await loadSkills();
				const updated = skills.find((s) => s.id === selected?.id);
				if (updated) selectSkill(updated);
			}
		} catch (e) {
			saveMsg = `Error: ${(e as Error)?.message ?? e}`;
		}
	}

	async function deleteSkill(s: SkillNode) {
		if (!confirm(`Delete "${s.label}"?`)) return;
		try {
			await api.skillDelete(s.id);
			if (selected?.id === s.id) {
				selected = null;
				editing = false;
			}
			await loadSkills();
		} catch (e) {
			error = String((e as Error)?.message ?? e);
		}
	}

	function cancelEdit() {
		editing = false;
		creating = false;
		saveMsg = '';
	}
</script>

<div class="space-y-4">
	<!-- Header -->
	<div class="card preset-filled-surface-100 p-4 flex justify-between items-center">
		<div>
			<h3 class="h3">Skills</h3>
			<p class="text-sm opacity-70">Manage reusable skill nodes (type=skill) — searchable, editable, creatable</p>
		</div>
		<button class="btn btn-sm preset-filled-primary-500" onclick={startCreate}>+ New Skill</button>
	</div>

	<!-- Search -->
	<div class="card preset-filled-surface-100 p-3">
		<div class="flex gap-2">
			<input
				class="input flex-1 text-sm"
				placeholder="Search skills by label, summary, or content…"
				bind:value={query}
				oninput={onSearchInput}
				onkeydown={(e) => { if (e.key === 'Escape') { query = ''; filtered = skills; } }}
			/>
			{#if query}
				<button class="btn btn-sm preset-tonal" onclick={() => { query = ''; filtered = skills; }}>✕</button>
			{/if}
			<span class="badge preset-tonal text-[10px] self-center">{filtered.length} / {skills.length}</span>
		</div>
	</div>

	{#if loading}
		<div class="card p-6 text-sm opacity-70">Loading skills…</div>
	{:else if error}
		<div class="card variant-filled-error-500 p-4 text-sm text-surface-50">{error}</div>
	{:else if skills.length === 0}
		<div class="card preset-outlined-surface-200 p-8 text-center space-y-2">
			<div class="text-3xl">⚡</div>
			<div class="h4">No skills yet</div>
			<p class="text-sm opacity-70">Create your first skill to get started.</p>
			<button class="btn btn-sm preset-filled-primary-500" onclick={startCreate}>+ New Skill</button>
		</div>
	{:else}
		<div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
			<!-- List panel -->
			<div class="lg:col-span-1 space-y-2">
				{#each filtered as s (s.id)}
					<button
						class="w-full text-left card preset-filled-surface-100 p-3 cursor-pointer hover:preset-tonal {selected?.id === s.id ? 'preset-tonal-primary ring-1 ring-primary-500' : ''}"
						onclick={() => selectSkill(s)}
					>
						<div class="flex justify-between items-start gap-2">
							<span class="font-medium text-sm truncate">{s.label}</span>
							<span class="badge preset-tonal text-[10px] shrink-0">{(s.importance ?? 0).toFixed(1)}</span>
						</div>
						{#if s.summary}
							<p class="text-xs opacity-70 mt-1 line-clamp-2">{s.summary}</p>
						{/if}
						<div class="flex gap-2 mt-1 text-[10px] opacity-50">
							<span>access: {s.accessCount ?? 0}</span>
						</div>
					</button>
				{/each}
				{#if filtered.length === 0}
					<div class="card preset-outlined-surface-200 p-4 text-center text-sm opacity-70">
						No skills match "{query}"
					</div>
				{/if}
			</div>

			<!-- Detail / Edit panel -->
			<div class="lg:col-span-2">
				{#if creating || editing}
					<!-- Edit / Create form -->
					<div class="card preset-filled-surface-100 p-4 space-y-3">
						<h4 class="h5">{creating ? 'New Skill' : `Edit: ${selected?.label}`}</h4>
						{#if saveMsg}<div class="text-sm {saveMsg.startsWith('Error') ? 'text-error-500' : 'text-success-500'}">{saveMsg}</div>{/if}
						{#if creating}
							<label class="block text-xs font-bold opacity-70" for="skill-label">Label *</label>
							<input id="skill-label" class="input w-full text-sm" placeholder="skill:my-pattern" bind:value={editLabel} />
						{/if}
						<label class="block text-xs font-bold opacity-70" for="skill-summary">Summary</label>
						<input id="skill-summary" class="input w-full text-sm" placeholder="1-2 line summary" bind:value={editSummary} />
						<label class="block text-xs font-bold opacity-70" for="skill-keywords">Keywords (comma-separated)</label>
						<input id="skill-keywords" class="input w-full text-sm" placeholder="svelte,component,pattern" bind:value={editKeywords} />
						<label class="block text-xs font-bold opacity-70" for="skill-importance">Importance (0–2)</label>
						<input id="skill-importance" type="number" class="input w-full text-sm" min="0" max="2" step="0.1" bind:value={editImportance} />
						<label class="block text-xs font-bold opacity-70" for="skill-content">Content (Markdown) *</label>
						<textarea id="skill-content" class="textarea w-full text-sm font-mono" rows="16" placeholder="# Skill Title&#10;&#10;Instructions here…" bind:value={editContent}></textarea>
						<div class="flex gap-2">
							<button class="btn btn-sm preset-filled-primary-500" onclick={save}>{creating ? 'Create' : 'Save'}</button>
							<button class="btn btn-sm preset-tonal" onclick={cancelEdit}>Cancel</button>
						</div>
					</div>
				{:else if selected}
					<!-- Detail view -->
					{@const sel = selected}
					<div class="card preset-filled-surface-100 p-4 space-y-3">
						<div class="flex justify-between items-start gap-2">
							<div>
								<h4 class="h5">{sel.label}</h4>
								{#if sel.summary}
									<p class="text-sm opacity-70 mt-1">{sel.summary}</p>
								{/if}
							</div>
							<div class="flex gap-2 shrink-0">
								<button class="btn btn-sm preset-tonal" onclick={() => startEdit(sel)}>Edit</button>
								<button class="btn btn-sm preset-tonal text-error-500" onclick={() => deleteSkill(sel)}>Delete</button>
							</div>
						</div>
						<div class="flex gap-3 text-xs opacity-60">
							<span>importance: {(sel.importance ?? 0).toFixed(2)}</span>
							<span>access: {sel.accessCount ?? 0}</span>
							{#if sel.updatedAt}<span>updated: {new Date(sel.updatedAt).toLocaleDateString()}</span>{/if}
						</div>
						<pre class="text-xs font-mono whitespace-pre-wrap bg-surface-50 dark:bg-surface-800 p-3 rounded-lg overflow-auto max-h-[60vh]">{sel.content}</pre>
					</div>
				{:else}
					<div class="card preset-outlined-surface-200 p-8 text-center text-sm opacity-70">
						Select a skill from the list to view, edit, or delete it.
					</div>
				{/if}
			</div>
		</div>
	{/if}
</div>
