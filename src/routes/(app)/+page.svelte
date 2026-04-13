<script lang="ts">
	let { data } = $props();
</script>

<div class="page">
	<div class="page-header">
		<h1>Dashboard</h1>
		<p class="subtitle">Project overview</p>
	</div>

	{#if data.projectSummaries.length === 0}
		<div class="empty-state">
			<p>No projects yet.</p>
			<a href="/projects" class="btn btn-accent">Create your first project</a>
		</div>
	{:else}
		<div class="project-grid">
			{#each data.projectSummaries as project}
				<a href="/projects/{project.id}/board" class="project-card">
					<div class="card-header">
						<h3 class="card-title">{project.name}</h3>
						<span class="status-badge" class:archived={project.status === 'archived'}>
							{project.status}
						</span>
					</div>

					{#if project.description}
						<p class="card-desc">{project.description}</p>
					{/if}

					<div class="progress-section">
						<div class="progress-label">
							<span>{project.completedTasks} / {project.totalTasks} tasks</span>
							<span class="progress-pct">
								{project.totalTasks > 0 ? Math.round((project.completedTasks / project.totalTasks) * 100) : 0}%
							</span>
						</div>
						<div class="progress-bar">
							<div
								class="progress-fill"
								style="width: {project.totalTasks > 0 ? (project.completedTasks / project.totalTasks) * 100 : 0}%"
							></div>
						</div>
					</div>

					<div class="card-meta">
						<span class="meta-item">{project.openMilestones} open milestone{project.openMilestones !== 1 ? 's' : ''}</span>
					</div>
				</a>
			{/each}
		</div>
	{/if}
</div>

<style>
	.page { padding: 24px 32px; max-width: 1200px; }
	.page-header { margin-bottom: 24px; }
	.page-header h1 { font-size: 22px; font-weight: 700; }
	.subtitle { font-size: 13px; color: var(--text-muted); margin-top: 4px; }

	.empty-state {
		text-align: center; padding: 64px 24px;
		color: var(--text-muted); font-size: 14px;
	}
	.btn { display: inline-block; padding: 8px 16px; border-radius: 6px; font-size: 13px; font-weight: 600; text-decoration: none; cursor: pointer; border: none; font-family: inherit; }
	.btn-accent { background: var(--accent); color: var(--bg); margin-top: 12px; }
	.btn-accent:hover { opacity: 0.9; text-decoration: none; }

	.project-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
		gap: 16px;
	}

	.project-card {
		background: var(--bg-surface);
		border: 1px solid var(--border);
		border-radius: 10px;
		padding: 16px 20px;
		text-decoration: none;
		color: var(--text);
		transition: border-color 0.15s, background 0.15s;
		display: block;
	}
	.project-card:hover {
		border-color: var(--accent);
		background: var(--bg-hover);
		text-decoration: none;
	}

	.card-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
	.card-title { font-size: 15px; font-weight: 600; }
	.status-badge {
		font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px;
		padding: 2px 8px; border-radius: 6px;
		background: var(--green); color: var(--bg);
	}
	.status-badge.archived { background: var(--text-muted); }

	.card-desc { font-size: 12px; color: var(--text-muted); margin-bottom: 12px; line-height: 1.5; }

	.progress-section { margin-bottom: 12px; }
	.progress-label { display: flex; justify-content: space-between; font-size: 11px; color: var(--text-muted); margin-bottom: 6px; }
	.progress-pct { font-weight: 600; color: var(--text); }
	.progress-bar { height: 6px; background: var(--border); border-radius: 3px; overflow: hidden; }
	.progress-fill { height: 100%; background: var(--accent); border-radius: 3px; transition: width 0.3s; }

	.card-meta { display: flex; gap: 12px; }
	.meta-item { font-size: 11px; color: var(--text-muted); }

	@media (max-width: 768px) {
		.page { padding: 16px; }
		.project-grid { grid-template-columns: 1fr; }
	}
</style>
