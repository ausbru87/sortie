<script lang="ts">
	import { goto, invalidateAll } from '$app/navigation';

	let { data } = $props();

	let showNewForm = $state(false);
	let newName = $state('');
	let newDescription = $state('');
	let creating = $state(false);

	async function createProject() {
		if (!newName.trim()) return;
		creating = true;
		try {
			const id = crypto.randomUUID();
			const res = await fetch('/api/projects', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ id, name: newName.trim(), description: newDescription.trim() || undefined })
			});
			if (res.ok) {
				newName = '';
				newDescription = '';
				showNewForm = false;
				await invalidateAll();
			}
		} finally {
			creating = false;
		}
	}
</script>

<div class="page">
	<div class="page-header">
		<h1>Projects</h1>
		<button class="btn btn-accent" onclick={() => (showNewForm = !showNewForm)}>
			{showNewForm ? 'Cancel' : '+ New Project'}
		</button>
	</div>

	{#if showNewForm}
		<div class="new-form">
			<div class="form-row">
				<label class="form-label" for="new-name">Name</label>
				<input id="new-name" type="text" class="form-input" bind:value={newName} placeholder="Project name" />
			</div>
			<div class="form-row">
				<label class="form-label" for="new-desc">Description</label>
				<input id="new-desc" type="text" class="form-input" bind:value={newDescription} placeholder="Optional description" />
			</div>
			<button class="btn btn-accent" disabled={!newName.trim() || creating} onclick={createProject}>
				{creating ? 'Creating...' : 'Create Project'}
			</button>
		</div>
	{/if}

	{#if data.projectList.length === 0}
		<div class="empty-state">No projects yet. Create one above.</div>
	{:else}
		<div class="project-list">
			{#each data.projectList as project}
				<a href="/projects/{project.id}/board" class="project-row">
					<div class="row-main">
						<span class="row-name">{project.name}</span>
						<span class="status-badge" class:archived={project.status === 'archived'}>{project.status}</span>
					</div>
					<div class="row-meta">
						<span>{project.taskCount} task{project.taskCount !== 1 ? 's' : ''}</span>
						{#if project.description}
							<span class="row-desc">{project.description}</span>
						{/if}
					</div>
				</a>
			{/each}
		</div>
	{/if}
</div>

<style>
	.page { padding: 24px 32px; max-width: 900px; }
	.page-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; }
	.page-header h1 { font-size: 22px; font-weight: 700; }

	.btn { display: inline-flex; align-items: center; padding: 8px 16px; border-radius: 6px; font-size: 13px; font-weight: 600; text-decoration: none; cursor: pointer; border: none; font-family: inherit; }
	.btn-accent { background: var(--accent); color: var(--bg); }
	.btn-accent:hover { opacity: 0.9; }
	.btn-accent:disabled { opacity: 0.5; cursor: not-allowed; }

	.new-form {
		background: var(--bg-surface); border: 1px solid var(--border); border-radius: 10px;
		padding: 16px 20px; margin-bottom: 20px; display: flex; flex-direction: column; gap: 12px;
	}
	.form-row { display: flex; flex-direction: column; gap: 4px; }
	.form-label { font-size: 11px; font-weight: 600; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.5px; }
	.form-input {
		padding: 8px 12px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px;
		color: var(--text); font-size: 13px; font-family: inherit; outline: none;
	}
	.form-input:focus { border-color: var(--accent); }
	.form-input::placeholder { color: var(--text-muted); }

	.empty-state { text-align: center; padding: 64px 24px; color: var(--text-muted); font-size: 14px; }

	.project-list { display: flex; flex-direction: column; gap: 8px; }
	.project-row {
		display: block; background: var(--bg-surface); border: 1px solid var(--border); border-radius: 10px;
		padding: 14px 20px; text-decoration: none; color: var(--text);
		transition: border-color 0.15s, background 0.15s;
	}
	.project-row:hover { border-color: var(--accent); background: var(--bg-hover); text-decoration: none; }

	.row-main { display: flex; align-items: center; gap: 10px; margin-bottom: 4px; }
	.row-name { font-size: 15px; font-weight: 600; }
	.status-badge {
		font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px;
		padding: 2px 8px; border-radius: 6px;
		background: var(--green); color: var(--bg);
	}
	.status-badge.archived { background: var(--text-muted); }

	.row-meta { display: flex; gap: 12px; font-size: 12px; color: var(--text-muted); }
	.row-desc { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 400px; }

	@media (max-width: 768px) {
		.page { padding: 16px; }
		.page-header { flex-direction: column; align-items: flex-start; gap: 12px; }
	}
</style>
