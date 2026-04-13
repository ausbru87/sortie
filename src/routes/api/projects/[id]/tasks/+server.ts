import { json, error } from '@sveltejs/kit';
import { getProjectById } from '$lib/server/db/queries/projects';
import { getTasksByProject, createTask } from '$lib/server/db/queries/tasks';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url }) => {
	const project = await getProjectById(params.id);
	if (!project) throw error(404, { message: `Project not found: ${params.id}` });

	const filters = {
		statusId: url.searchParams.get('statusId') || undefined,
		milestoneId: url.searchParams.get('milestoneId') || undefined,
		priority: url.searchParams.get('priority') || undefined,
		labelId: url.searchParams.get('labelId') || undefined
	};

	const tasks = await getTasksByProject(params.id, filters);
	return json({ tasks });
};

export const POST: RequestHandler = async ({ params, request }) => {
	const project = await getProjectById(params.id);
	if (!project) throw error(404, { message: `Project not found: ${params.id}` });

	const body = await request.json();
	if (!body.id || !body.title) {
		return json({ error: 'id and title are required' }, { status: 400 });
	}

	const task = await createTask({ ...body, projectId: params.id });
	return json({ ok: true, task }, { status: 201 });
};
