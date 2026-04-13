<script lang="ts">
	import { invalidateAll } from '$app/navigation';

	let { data } = $props();

	// ── Project info ──────────────────────────────────────────────────
	let projectName = $state('');
	let projectDescription = $state('');
	let projectStatus = $state('active');
	let savingProject = $state(false);

	// Sync form fields when data changes (e.g. after invalidateAll)
	$effect(() => {
		projectName = data.project.name;
		projectDescription = data.project.description || '';
		projectStatus = data.project.status;
	});

	async function saveProject() {
		savingProject = true;
		try {
			await fetch(`/api/projects/${data.project.id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name: projectName, description: projectDescription || null, status: projectStatus })
			});
			await invalidateAll();
		} finally {
			savingProject = false;
		}
	}

	// ── Statuses ──────────────────────────────────────────────────────
	let newStatusName = $state('');
	let newStatusSortOrder = $state(0);
	let addingStatus = $state(false);

	async function addStatus() {
		if (!newStatusName.trim()) return;
		addingStatus = true;
		try {
			const id = crypto.randomUUID();
			await fetch(`/api/projects/${data.project.id}/statuses`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ id, name: newStatusName.trim(), sortOrder: newStatusSortOrder })
			});
			newStatusName = '';
			newStatusSortOrder = 0;
			await invalidateAll();
		} finally {
			addingStatus = false;
		}
	}

	async function deleteStatus(statusId: string) {
		if (!confirm('Delete this status? Tasks in this status will become unassigned.')) return;
		await fetch(`/api/projects/${data.project.id}/statuses/${statusId}`, { method: 'DELETE' });
		await invalidateAll();
	}

	async function updateStatus(statusId: string, updates: Record<string, any>) {
		await fetch(`/api/projects/${data.project.id}/statuses/${statusId}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(updates)
		});
		await invalidateAll();
	}

	// ── Milestones ────────────────────────────────────────────────────
	let newMilestoneName = $state('');
	let newMilestoneDueDate = $state('');
	let addingMilestone = $state(false);

	async function addMilestone() {
		if (!newMilestoneName.trim()) return;
		addingMilestone = true;
		try {
			const id = crypto.randomUUID();
			await fetch(`/api/projects/${data.project.id}/milestones`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ id, name: newMilestoneName.trim(), dueDate: newMilestoneDueDate || null })
			});
			newMilestoneName = '';
			newMilestoneDueDate = '';
			await invalidateAll();
		} finally {
			addingMilestone = false;
		}
	}

	async function deleteMilestone(milestoneId: string) {
		if (!confirm('Delete this milestone?')) return;
		await fetch(`/api/projects/${data.project.id}/milestones/${milestoneId}`, { method: 'DELETE' });
		await invalidateAll();
	}

	async function toggleMilestoneStatus(milestoneId: string, currentStatus: string) {
		const newStatus = currentStatus === 'open' ? 'closed' : 'open';
		await fetch(`/api/projects/${data.project.id}/milestones/${milestoneId}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ status: newStatus })
		});
		await invalidateAll();
	}

	// ── Labels ────────────────────────────────────────────────────────
	let newLabelName = $state('');
	let newLabelColor = $state('#58a6ff');
	let addingLabel = $state(false);

	async function addLabel() {
		if (!newLabelName.trim()) return;
		addingLabel = true;
		try {
			const id = crypto.randomUUID();
			await fetch(`/api/projects/${data.project.id}/labels`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ id, name: newLabelName.trim(), color: newLabelColor })
			});
			newLabelName = '';
			newLabelColor = '#58a6ff';
			await invalidateAll();
		} finally {
			addingLabel = false;
		}
	}

	async function deleteLabel(labelId: string) {
		if (!confirm('Delete this label?')) return;
		await fetch(`/api/projects/${data.project.id}/labels/${labelId}`, { method: 'DELETE' });
		await invalidateAll();
	}

	async function updateLabel(labelId: string, updates: Record<string, any>) {
		await fetch(`/api/projects/${data.project.id}/labels/${labelId}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(updates)
		});
		await invalidateAll();
	}
</script>

<div class="page">
	<div class="page-header">
		<div>
			<h1>Project Settings</h1>
			<p class="subtitle">{data.project.name}</p>
		</div>
		<a href="/projects/{data.project.id}/board" class="btn btn-muted">Back to Board</a>
	</div>

	<!-- Project Info -->
	<section class="settings-section">
		<h2 class="section-title">Project Info</h2>
		<div class="settings-card">
			<div class="form-group">
				<label class="form-label" for="proj-name">Name</label>
				<input id="proj-name" type="text" class="form-input" bind:value={projectName} />
			</div>
			<div class="form-group">
				<label class="form-label" for="proj-desc">Description</label>
				<input id="proj-desc" type="text" class="form-input" bind:value={projectDescription} placeholder="Optional" />
			</div>
			<div class="form-group">
				<label class="form-label" for="proj-status">Status</label>
				<select id="proj-status" class="form-select" bind:value={projectStatus}>
					<option value="active">Active</option>
					<option value="archived">Archived</option>
				</select>
			</div>
			<button class="btn btn-accent" disabled={savingProject} onclick={saveProject}>
				{savingProject ? 'Saving...' : 'Save'}
			</button>
		</div>
	</section>

	<!-- Statuses -->
	<section class="settings-section">
		<h2 class="section-title">Statuses</h2>
		<div class="settings-card">
			{#if data.project.statuses.length > 0}
				<div class="item-list">
					{#each data.project.statuses as status}
						<div class="item-row">
							<div class="item-info">
								<span class="item-name">{status.name}</span>
								<span class="item-meta">order: {status.sortOrder ?? '-'}</span>
								<button
									class="toggle-btn"
									class:closed={status.isClosed}
									onclick={() => updateStatus(status.id, { isClosed: !status.isClosed })}
								>
									{status.isClosed ? 'Closed' : 'Open'}
								</button>
							</div>
							<button class="btn btn-sm btn-danger" onclick={() => deleteStatus(status.id)}>Remove</button>
						</div>
					{/each}
				</div>
			{:else}
				<p class="empty-text">No statuses defined.</p>
			{/if}

			<div class="add-form">
				<input type="text" class="form-input" bind:value={newStatusName} placeholder="Status name..." />
				<input type="number" class="form-input form-input-narrow" bind:value={newStatusSortOrder} placeholder="Order" />
				<button class="btn btn-accent btn-sm" disabled={!newStatusName.trim() || addingStatus} onclick={addStatus}>Add Status</button>
			</div>
		</div>
	</section>

	<!-- Milestones -->
	<section class="settings-section">
		<h2 class="section-title">Milestones</h2>
		<div class="settings-card">
			{#if data.project.milestones.length > 0}
				<div class="item-list">
					{#each data.project.milestones as milestone}
						<div class="item-row">
							<div class="item-info">
								<span class="item-name">{milestone.name}</span>
								{#if milestone.dueDate}
									<span class="item-meta">due: {milestone.dueDate}</span>
								{/if}
								<button
									class="toggle-btn"
									class:closed={milestone.status === 'closed'}
									onclick={() => toggleMilestoneStatus(milestone.id, milestone.status)}
								>
									{milestone.status}
								</button>
							</div>
							<button class="btn btn-sm btn-danger" onclick={() => deleteMilestone(milestone.id)}>Remove</button>
						</div>
					{/each}
				</div>
			{:else}
				<p class="empty-text">No milestones defined.</p>
			{/if}

			<div class="add-form">
				<input type="text" class="form-input" bind:value={newMilestoneName} placeholder="Milestone name..." />
				<input type="date" class="form-input form-input-narrow" bind:value={newMilestoneDueDate} />
				<button class="btn btn-accent btn-sm" disabled={!newMilestoneName.trim() || addingMilestone} onclick={addMilestone}>Add Milestone</button>
			</div>
		</div>
	</section>

	<!-- Labels -->
	<section class="settings-section">
		<h2 class="section-title">Labels</h2>
		<div class="settings-card">
			{#if data.project.labels.length > 0}
				<div class="item-list">
					{#each data.project.labels as label}
						<div class="item-row">
							<div class="item-info">
								<span class="label-swatch" style="background: {label.color || 'var(--text-muted)'}"></span>
								<span class="item-name">{label.name}</span>
								<input
									type="color"
									class="color-picker"
									value={label.color || '#8b949e'}
									onchange={(e) => updateLabel(label.id, { color: (e.target as HTMLInputElement).value })}
								/>
							</div>
							<button class="btn btn-sm btn-danger" onclick={() => deleteLabel(label.id)}>Remove</button>
						</div>
					{/each}
				</div>
			{:else}
				<p class="empty-text">No labels defined.</p>
			{/if}

			<div class="add-form">
				<input type="text" class="form-input" bind:value={newLabelName} placeholder="Label name..." />
				<input type="color" class="color-picker" bind:value={newLabelColor} />
				<button class="btn btn-accent btn-sm" disabled={!newLabelName.trim() || addingLabel} onclick={addLabel}>Add Label</button>
			</div>
		</div>
	</section>
</div>

<style>
	.page { padding: 24px 32px; max-width: 800px; }
	.page-header { display: flex; align-items: flex-start; justify-content: space-between; margin-bottom: 24px; }
	.page-header h1 { font-size: 22px; font-weight: 700; }
	.subtitle { font-size: 13px; color: var(--text-muted); margin-top: 2px; }

	.btn { display: inline-flex; align-items: center; padding: 8px 16px; border-radius: 6px; font-size: 13px; font-weight: 600; cursor: pointer; border: none; font-family: inherit; text-decoration: none; }
	.btn-accent { background: var(--accent); color: var(--bg); }
	.btn-accent:hover { opacity: 0.9; }
	.btn-accent:disabled { opacity: 0.5; cursor: not-allowed; }
	.btn-muted { background: var(--bg-hover); color: var(--text-muted); }
	.btn-muted:hover { color: var(--text); text-decoration: none; }
	.btn-danger { background: var(--red); color: #fff; }
	.btn-danger:hover { opacity: 0.9; }
	.btn-sm { padding: 4px 10px; font-size: 11px; }

	.settings-section { margin-bottom: 28px; }
	.section-title { font-size: 15px; font-weight: 700; margin-bottom: 10px; }

	.settings-card {
		background: var(--bg-surface); border: 1px solid var(--border); border-radius: 10px;
		padding: 16px 20px; display: flex; flex-direction: column; gap: 12px;
	}

	.form-group { display: flex; flex-direction: column; gap: 4px; }
	.form-label { font-size: 11px; font-weight: 600; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.5px; }
	.form-input, .form-select {
		padding: 8px 12px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px;
		color: var(--text); font-size: 13px; font-family: inherit; outline: none;
	}
	.form-input:focus, .form-select:focus { border-color: var(--accent); }
	.form-input::placeholder { color: var(--text-muted); }
	.form-input-narrow { max-width: 120px; }

	.item-list { display: flex; flex-direction: column; gap: 6px; }
	.item-row {
		display: flex; align-items: center; justify-content: space-between; gap: 8px;
		padding: 8px 12px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px;
	}
	.item-info { display: flex; align-items: center; gap: 8px; flex: 1; }
	.item-name { font-size: 13px; font-weight: 500; }
	.item-meta { font-size: 11px; color: var(--text-muted); }
	.empty-text { font-size: 13px; color: var(--text-muted); font-style: italic; }

	.toggle-btn {
		font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.3px;
		padding: 2px 8px; border-radius: 6px; cursor: pointer; border: none; font-family: inherit;
		background: var(--green); color: var(--bg);
	}
	.toggle-btn.closed { background: var(--text-muted); }

	.add-form { display: flex; gap: 8px; align-items: center; padding-top: 8px; border-top: 1px solid var(--border); }

	.label-swatch { width: 14px; height: 14px; border-radius: 3px; flex-shrink: 0; }
	.color-picker {
		width: 32px; height: 28px; border: 1px solid var(--border); border-radius: 4px;
		background: var(--bg); cursor: pointer; padding: 1px;
	}

	@media (max-width: 768px) {
		.page { padding: 16px; }
		.add-form { flex-wrap: wrap; }
		.page-header { flex-direction: column; gap: 12px; }
	}
</style>
