import { eq, and, sql, inArray } from 'drizzle-orm';
import { db } from '../index';
import { tasks, taskLabels, taskComments, taskBlockers } from '../schema';

export interface TaskFilters {
	statusId?: string;
	milestoneId?: string;
	priority?: string;
	labelId?: string;
}

export async function getTasksByProject(projectId: string, filters?: TaskFilters) {
	// Build where conditions
	const conditions = [eq(tasks.projectId, projectId)];
	if (filters?.statusId) conditions.push(eq(tasks.statusId, filters.statusId));
	if (filters?.milestoneId) conditions.push(eq(tasks.milestoneId, filters.milestoneId));
	if (filters?.priority) conditions.push(eq(tasks.priority, filters.priority));

	let result = await db.query.tasks.findMany({
		where: and(...conditions),
		with: {
			labels: { with: { label: true } },
			comments: true,
			blockers: true,
			status: true,
			milestone: true
		},
		orderBy: (t, { desc }) => [desc(t.updatedAt)]
	});

	// Filter by labelId in JS (requires join through taskLabels)
	if (filters?.labelId) {
		result = result.filter((t) =>
			t.labels.some((tl) => tl.labelId === filters.labelId)
		);
	}

	return result;
}

export async function getTaskById(id: string) {
	return db.query.tasks.findFirst({
		where: eq(tasks.id, id),
		with: {
			labels: { with: { label: true } },
			comments: { orderBy: (c, { asc }) => [asc(c.createdAt)] },
			blockers: { with: { blocker: true } },
			blocking: { with: { task: true } },
			status: true,
			milestone: true,
			project: true
		}
	});
}

export interface CreateTaskData {
	id: string;
	projectId: string;
	title: string;
	statusId?: string;
	milestoneId?: string | null;
	priority?: string;
	description?: string;
	closure?: string;
	dueDate?: string | null;
	resourceRef?: string | null;
	labelIds?: string[];
	blockedBy?: string[];
}

export async function createTask(data: CreateTaskData) {
	const { labelIds, blockedBy, ...taskData } = data;

	db.insert(tasks).values(taskData).run();

	if (labelIds?.length) {
		for (const labelId of labelIds) {
			db.insert(taskLabels).values({ taskId: data.id, labelId }).run();
		}
	}

	if (blockedBy?.length) {
		for (const blockerId of blockedBy) {
			db.insert(taskBlockers).values({ taskId: data.id, blockedBy: blockerId }).run();
		}
	}

	return getTaskById(data.id);
}

export interface UpdateTaskData {
	title?: string;
	statusId?: string;
	milestoneId?: string | null;
	priority?: string;
	description?: string;
	closure?: string;
	dueDate?: string | null;
	resourceRef?: string | null;
	labelIds?: string[];
	blockedBy?: string[];
	addComment?: { body: string; author?: string };
}

export async function updateTask(id: string, data: UpdateTaskData) {
	const { labelIds, blockedBy, addComment, ...taskFields } = data;

	// Update task fields if any provided
	if (Object.keys(taskFields).length > 0) {
		db.update(tasks)
			.set({ ...taskFields, updatedAt: sql`(datetime('now'))` })
			.where(eq(tasks.id, id))
			.run();
	}

	// Sync labels if provided
	if (labelIds !== undefined) {
		db.delete(taskLabels).where(eq(taskLabels.taskId, id)).run();
		for (const labelId of labelIds) {
			db.insert(taskLabels).values({ taskId: id, labelId }).run();
		}
	}

	// Sync blockers if provided
	if (blockedBy !== undefined) {
		db.delete(taskBlockers).where(eq(taskBlockers.taskId, id)).run();
		for (const blockerId of blockedBy) {
			db.insert(taskBlockers).values({ taskId: id, blockedBy: blockerId }).run();
		}
	}

	// Add comment if provided
	if (addComment) {
		db.insert(taskComments)
			.values({ taskId: id, body: addComment.body, author: addComment.author })
			.run();
	}

	return getTaskById(id);
}

export async function deleteTask(id: string) {
	return db.delete(tasks).where(eq(tasks.id, id)).run();
}
