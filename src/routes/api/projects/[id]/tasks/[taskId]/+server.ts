import { json, error } from '@sveltejs/kit';
import { getTaskById, updateTask, deleteTask } from '$lib/server/db/queries/tasks';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params }) => {
	const task = await getTaskById(params.taskId);
	if (!task) throw error(404, { message: `Task not found: ${params.taskId}` });
	return json({ task });
};

export const PATCH: RequestHandler = async ({ params, request }) => {
	const existing = await getTaskById(params.taskId);
	if (!existing) throw error(404, { message: `Task not found: ${params.taskId}` });

	const updates = await request.json();
	const task = await updateTask(params.taskId, updates);
	return json({ ok: true, task });
};

export const DELETE: RequestHandler = async ({ params }) => {
	const existing = await getTaskById(params.taskId);
	if (!existing) throw error(404, { message: `Task not found: ${params.taskId}` });

	await deleteTask(params.taskId);
	return json({ ok: true });
};
