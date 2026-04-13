<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import MarkdownRenderer from '$lib/components/MarkdownRenderer.svelte';

	let { data } = $props();

	// Task detail modal state
	let selectedTask = $state<any>(null);
	let editTitle = $state('');
	let editDescription = $state('');
	let editPriority = $state('');
	let editStatusId = $state('');
	let editMilestoneId = $state('');
	let editClosure = $state('');
	let editLabelIds = $state<string[]>([]);
	let saving = $state(false);
	let newComment = $state('');

	// New task state
	let newTaskStatusId = $state('');
	let newTaskTitle = $state('');
	let showNewTask = $state(false);
	let creatingTask = $state(false);

	// Group tasks by status
	let columns = $derived(
		data.project.statuses.map((status) => ({
			...status,
			tasks: data.tasks.filter((t) => t.status?.id === status.id)
		}))
	);

	// Unassigned tasks (no status)
	let unassigned = $derived(data.tasks.filter((t) => !t.status));

	function openTask(task: any) {
		selectedTask = task;
		editTitle = task.title;
		editDescription = task.description || '';
		editPriority = task.priority || '';
		editStatusId = task.status?.id || '';
		editMilestoneId = task.milestoneId || '';
		editClosure = task.closure || '';
		editLabelIds = task.labels?.map((tl: any) => tl.labelId) || [];
		newComment = '';
	}

	function closeModal() {
		selectedTask = null;
	}

	function toggleLabel(labelId: string) {
		if (editLabelIds.includes(labelId)) {
			editLabelIds = editLabelIds.filter((id) => id !== labelId);
		} else {
			editLabelIds = [...editLabelIds, labelId];
		}
	}

	async function saveTask() {
		if (!selectedTask) return;
		saving = true;
		try {
			const body: any = {
				title: editTitle,
				description: editDescription,
				priority: editPriority || null,
				statusId: editStatusId || null,
				milestoneId: editMilestoneId || null,
				closure: editClosure,
				labelIds: editLabelIds
			};
			if (newComment.trim()) {
				body.addComment = { body: newComment.trim() };
			}
			const res = await fetch(`/api/projects/${data.project.id}/tasks/${selectedTask.id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});
			if (res.ok) {
				selectedTask = null;
				newComment = '';
				await invalidateAll();
			}
		} finally {
			saving = false;
		}
	}

	function startNewTask(statusId: string) {
		newTaskStatusId = statusId;
		newTaskTitle = '';
		showNewTask = true;
	}

	async function createTask() {
		if (!newTaskTitle.trim()) return;
		creatingTask = true;
		try {
			const id = crypto.randomUUID();
			const res = await fetch(`/api/projects/${data.project.id}/tasks`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					id,
					title: newTaskTitle.trim(),
					statusId: newTaskStatusId
				})
			});
			if (res.ok) {
				showNewTask = false;
				newTaskTitle = '';
				await invalidateAll();
			}
		} finally {
			creatingTask = false;
		}
	}

	async function deleteTask() {
		if (!selectedTask) return;
		if (!confirm('Delete this task?')) return;
		const res = await fetch(`/api/projects/${data.project.id}/tasks/${selectedTask.id}`, {
			method: 'DELETE'
		});
		if (res.ok) {
			selectedTask = null;
			await invalidateAll();
		}
	}

	function priorityColor(p: string | null | undefined): string {
		if (p === 'p0') return 'var(--red)';
		if (p === 'p1') return 'var(--orange)';
		if (p === 'p2') return 'var(--yellow)';
		return 'var(--text-muted)';
	}
</script>

<div class="page">
	<div class="page-header">
		<div>
			<h1>{data.project.name}</h1>
			<p class="subtitle">Board view</p>
		</div>
		<a href="/projects/{data.project.id}/settings" class="btn btn-muted">Settings</a>
	</div>

	<div class="board">
		{#each columns as col}
			<div class="column">
				<div class="column-header">
					<span class="column-name">{col.name}</span>
					<span class="column-count">{col.tasks.length}</span>
				</div>

				<div class="column-body">
					{#each col.tasks as task}
						<button class="task-card" onclick={() => openTask(task)}>
							<div class="card-top">
								<span class="card-title">{task.title}</span>
							</div>
							<div class="card-meta">
								{#if task.priority}
									<span class="priority-badge" style="color: {priorityColor(task.priority)}">{task.priority.toUpperCase()}</span>
								{/if}
								{#if task.milestone}
									<span class="milestone-chip">{task.milestone.name}</span>
								{/if}
							</div>
							{#if task.labels && task.labels.length > 0}
								<div class="card-labels">
									{#each task.labels as tl}
										{#if tl.label}
											<span class="label-chip" style="background: {tl.label.color || 'var(--text-muted)'}; color: {tl.label.color ? '#fff' : 'var(--bg)'}">{tl.label.name}</span>
										{/if}
									{/each}
								</div>
							{/if}
						</button>
					{/each}

					{#if showNewTask && newTaskStatusId === col.id}
						<div class="new-task-form">
							<input
								type="text"
								class="new-task-input"
								bind:value={newTaskTitle}
								placeholder="Task title..."
								onkeydown={(e) => e.key === 'Enter' && createTask()}
							/>
							<div class="new-task-actions">
								<button class="btn btn-sm btn-accent" disabled={!newTaskTitle.trim() || creatingTask} onclick={createTask}>Add</button>
								<button class="btn btn-sm btn-muted" onclick={() => (showNewTask = false)}>Cancel</button>
							</div>
						</div>
					{:else}
						<button class="add-task-btn" onclick={() => startNewTask(col.id)}>+ Add task</button>
					{/if}
				</div>
			</div>
		{/each}

		{#if unassigned.length > 0}
			<div class="column">
				<div class="column-header">
					<span class="column-name">Unassigned</span>
					<span class="column-count">{unassigned.length}</span>
				</div>
				<div class="column-body">
					{#each unassigned as task}
						<button class="task-card" onclick={() => openTask(task)}>
							<div class="card-top">
								<span class="card-title">{task.title}</span>
							</div>
							<div class="card-meta">
								{#if task.priority}
									<span class="priority-badge" style="color: {priorityColor(task.priority)}">{task.priority.toUpperCase()}</span>
								{/if}
							</div>
						</button>
					{/each}
				</div>
			</div>
		{/if}
	</div>
</div>

<!-- Task detail modal -->
{#if selectedTask}
	<button class="modal-overlay" onclick={closeModal} aria-label="Close"></button>
	<div class="modal">
		<div class="modal-header">
			<h2>Task Detail</h2>
			<div class="modal-actions">
				<button class="btn btn-sm btn-danger" onclick={deleteTask}>Delete</button>
				<button class="btn btn-sm btn-muted" onclick={closeModal}>Close</button>
			</div>
		</div>

		<div class="modal-body">
			<div class="form-group">
				<label class="form-label" for="edit-title">Title</label>
				<input id="edit-title" type="text" class="form-input" bind:value={editTitle} />
			</div>

			<div class="form-group">
				<label class="form-label" for="edit-desc">Description</label>
				<textarea id="edit-desc" class="form-textarea" bind:value={editDescription} rows="4" placeholder="Markdown supported..."></textarea>
				{#if editDescription}
					<div class="preview-section">
						<span class="preview-label">Preview</span>
						<div class="preview-content">
							<MarkdownRenderer content={editDescription} />
						</div>
					</div>
				{/if}
			</div>

			<div class="form-row-inline">
				<div class="form-group">
					<label class="form-label" for="edit-status">Status</label>
					<select id="edit-status" class="form-select" bind:value={editStatusId}>
						<option value="">-- None --</option>
						{#each data.project.statuses as s}
							<option value={s.id}>{s.name}{s.isClosed ? ' (closed)' : ''}</option>
						{/each}
					</select>
				</div>

				<div class="form-group">
					<label class="form-label" for="edit-priority">Priority</label>
					<select id="edit-priority" class="form-select" bind:value={editPriority}>
						<option value="">-- None --</option>
						<option value="p0">P0 - Critical</option>
						<option value="p1">P1 - High</option>
						<option value="p2">P2 - Medium</option>
						<option value="p3">P3 - Low</option>
					</select>
				</div>

				<div class="form-group">
					<label class="form-label" for="edit-milestone">Milestone</label>
					<select id="edit-milestone" class="form-select" bind:value={editMilestoneId}>
						<option value="">-- None --</option>
						{#each data.project.milestones as m}
							<option value={m.id}>{m.name}</option>
						{/each}
					</select>
				</div>
			</div>

			{#if data.project.labels.length > 0}
				<div class="form-group">
					<span class="form-label">Labels</span>
					<div class="label-picker">
						{#each data.project.labels as label}
							<button
								class="label-toggle"
								class:selected={editLabelIds.includes(label.id)}
								style="--label-color: {label.color || 'var(--text-muted)'}"
								onclick={() => toggleLabel(label.id)}
							>
								{label.name}
							</button>
						{/each}
					</div>
				</div>
			{/if}

			<div class="form-group">
				<label class="form-label" for="edit-closure">Closure Notes</label>
				<textarea id="edit-closure" class="form-textarea" bind:value={editClosure} rows="2" placeholder="Notes on resolution..."></textarea>
			</div>

			<!-- Comments -->
			{#if selectedTask.comments && selectedTask.comments.length > 0}
				<div class="form-group">
					<span class="form-label">Comments</span>
					<div class="comments-list">
						{#each selectedTask.comments as comment}
							<div class="comment">
								<div class="comment-meta">
									{#if comment.author}<span class="comment-author">{comment.author}</span>{/if}
									<span class="comment-date">{comment.createdAt}</span>
								</div>
								<div class="comment-body">{comment.body}</div>
							</div>
						{/each}
					</div>
				</div>
			{/if}

			<div class="form-group">
				<label class="form-label" for="new-comment">Add Comment</label>
				<textarea id="new-comment" class="form-textarea" bind:value={newComment} rows="2" placeholder="Write a comment..."></textarea>
			</div>

			<!-- Blockers -->
			{#if selectedTask.blockers && selectedTask.blockers.length > 0}
				<div class="form-group">
					<span class="form-label">Blocked By</span>
					<div class="blockers-list">
						{#each selectedTask.blockers as blocker}
							<div class="blocker-item">
								{#if blocker.blocker}
									{blocker.blocker.title}
								{:else}
									{blocker.blockedBy}
								{/if}
							</div>
						{/each}
					</div>
				</div>
			{/if}
		</div>

		<div class="modal-footer">
			<button class="btn btn-accent" disabled={saving} onclick={saveTask}>
				{saving ? 'Saving...' : 'Save'}
			</button>
		</div>
	</div>
{/if}

<style>
	.page { padding: 24px 32px; }
	.page-header { display: flex; align-items: flex-start; justify-content: space-between; margin-bottom: 20px; }
	.page-header h1 { font-size: 22px; font-weight: 700; }
	.subtitle { font-size: 13px; color: var(--text-muted); margin-top: 2px; }

	.btn { display: inline-flex; align-items: center; padding: 8px 16px; border-radius: 6px; font-size: 13px; font-weight: 600; cursor: pointer; border: none; font-family: inherit; text-decoration: none; }
	.btn-accent { background: var(--accent); color: var(--bg); }
	.btn-accent:hover { opacity: 0.9; }
	.btn-accent:disabled { opacity: 0.5; cursor: not-allowed; }
	.btn-muted { background: var(--bg-hover); color: var(--text-muted); }
	.btn-muted:hover { color: var(--text); }
	.btn-danger { background: var(--red); color: #fff; }
	.btn-danger:hover { opacity: 0.9; }
	.btn-sm { padding: 4px 10px; font-size: 11px; }

	/* Board */
	.board {
		display: flex; gap: 16px; overflow-x: auto;
		padding-bottom: 16px; min-height: calc(100vh - 140px);
	}

	.column {
		min-width: 280px; max-width: 320px; flex: 1;
		background: var(--bg-surface); border: 1px solid var(--border); border-radius: 10px;
		display: flex; flex-direction: column;
	}
	.column-header {
		display: flex; align-items: center; justify-content: space-between;
		padding: 12px 14px; border-bottom: 1px solid var(--border);
	}
	.column-name { font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; }
	.column-count {
		font-size: 11px; font-weight: 700; color: var(--text-muted);
		background: var(--bg); padding: 2px 8px; border-radius: 10px;
	}
	.column-body { padding: 8px; flex: 1; display: flex; flex-direction: column; gap: 6px; }

	/* Task cards */
	.task-card {
		width: 100%; text-align: left;
		background: var(--bg); border: 1px solid var(--border); border-radius: 8px;
		padding: 10px 12px; cursor: pointer;
		transition: border-color 0.15s, background 0.15s;
		font-family: inherit; color: var(--text);
	}
	.task-card:hover { border-color: var(--accent); background: var(--bg-hover); }

	.card-top { margin-bottom: 6px; }
	.card-title { font-size: 13px; font-weight: 500; line-height: 1.4; }
	.card-meta { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
	.priority-badge { font-size: 10px; font-weight: 700; letter-spacing: 0.3px; }
	.milestone-chip {
		font-size: 10px; padding: 1px 6px; border-radius: 4px;
		background: var(--accent-dim); color: var(--accent); font-weight: 500;
	}
	.card-labels { display: flex; gap: 4px; flex-wrap: wrap; margin-top: 6px; }
	.label-chip {
		font-size: 10px; font-weight: 600; padding: 1px 8px; border-radius: 8px;
		line-height: 1.6;
	}

	/* Add task */
	.add-task-btn {
		width: 100%; padding: 8px; border: 1px dashed var(--border); border-radius: 6px;
		background: transparent; color: var(--text-muted); font-size: 12px; cursor: pointer;
		font-family: inherit; transition: color 0.15s, border-color 0.15s;
	}
	.add-task-btn:hover { color: var(--accent); border-color: var(--accent); }

	.new-task-form { display: flex; flex-direction: column; gap: 6px; }
	.new-task-input {
		width: 100%; padding: 8px 10px; background: var(--bg); border: 1px solid var(--border);
		border-radius: 6px; color: var(--text); font-size: 13px; font-family: inherit; outline: none;
	}
	.new-task-input:focus { border-color: var(--accent); }
	.new-task-input::placeholder { color: var(--text-muted); }
	.new-task-actions { display: flex; gap: 6px; }

	/* Modal */
	.modal-overlay {
		position: fixed; inset: 0; z-index: 50;
		background: rgba(0, 0, 0, 0.6); border: none; cursor: pointer;
	}
	.modal {
		position: fixed; z-index: 51;
		top: 50%; left: 50%; transform: translate(-50%, -50%);
		width: 90vw; max-width: 640px; max-height: 85vh;
		background: var(--bg-surface); border: 1px solid var(--border); border-radius: 12px;
		display: flex; flex-direction: column; overflow: hidden;
	}
	.modal-header {
		display: flex; align-items: center; justify-content: space-between;
		padding: 16px 20px; border-bottom: 1px solid var(--border);
	}
	.modal-header h2 { font-size: 15px; font-weight: 700; }
	.modal-actions { display: flex; gap: 6px; }
	.modal-body { padding: 16px 20px; overflow-y: auto; flex: 1; display: flex; flex-direction: column; gap: 14px; }
	.modal-footer { padding: 12px 20px; border-top: 1px solid var(--border); display: flex; justify-content: flex-end; }

	/* Form elements */
	.form-group { display: flex; flex-direction: column; gap: 4px; }
	.form-label { font-size: 11px; font-weight: 600; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.5px; }
	.form-input, .form-select, .form-textarea {
		padding: 8px 12px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px;
		color: var(--text); font-size: 13px; font-family: inherit; outline: none;
	}
	.form-input:focus, .form-select:focus, .form-textarea:focus { border-color: var(--accent); }
	.form-textarea { resize: vertical; }
	.form-select { cursor: pointer; }
	.form-row-inline { display: flex; gap: 12px; }
	.form-row-inline .form-group { flex: 1; }

	/* Preview */
	.preview-section { margin-top: 8px; }
	.preview-label { font-size: 10px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.5px; }
	.preview-content { margin-top: 4px; padding: 8px 12px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; font-size: 13px; }

	/* Label picker */
	.label-picker { display: flex; gap: 6px; flex-wrap: wrap; }
	.label-toggle {
		font-size: 11px; padding: 4px 10px; border-radius: 6px; cursor: pointer;
		border: 1px solid var(--border); background: var(--bg);
		color: var(--text-muted); font-family: inherit; font-weight: 500;
		transition: all 0.15s;
	}
	.label-toggle:hover { border-color: var(--label-color); color: var(--text); }
	.label-toggle.selected {
		background: var(--label-color); color: #fff; border-color: var(--label-color);
	}

	/* Comments */
	.comments-list { display: flex; flex-direction: column; gap: 8px; }
	.comment {
		padding: 8px 10px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px;
	}
	.comment-meta { display: flex; gap: 8px; margin-bottom: 4px; }
	.comment-author { font-size: 11px; font-weight: 600; color: var(--accent); }
	.comment-date { font-size: 11px; color: var(--text-muted); }
	.comment-body { font-size: 13px; color: var(--text); line-height: 1.5; }

	/* Blockers */
	.blockers-list { display: flex; flex-direction: column; gap: 4px; }
	.blocker-item {
		padding: 6px 10px; background: var(--bg); border: 1px solid var(--border);
		border-left: 3px solid var(--red); border-radius: 4px;
		font-size: 12px; color: var(--text-muted);
	}

	@media (max-width: 768px) {
		.page { padding: 16px; }
		.board { flex-direction: column; }
		.column { min-width: 100%; max-width: 100%; }
		.modal { width: 95vw; max-height: 90vh; }
		.form-row-inline { flex-direction: column; }
	}
</style>
