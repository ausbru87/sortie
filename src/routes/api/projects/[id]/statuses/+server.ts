import { json, error } from '@sveltejs/kit';
import { getProjectById } from '$lib/server/db/queries/projects';
import { getStatusesByProject, createStatus } from '$lib/server/db/queries/statuses';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params }) => {
	const project = await getProjectById(params.id);
	if (!project) throw error(404, { message: `Project not found: ${params.id}` });

	const statuses = await getStatusesByProject(params.id);
	return json({ statuses });
};

export const POST: RequestHandler = async ({ params, request }) => {
	const project = await getProjectById(params.id);
	if (!project) throw error(404, { message: `Project not found: ${params.id}` });

	const body = await request.json();
	if (!body.id || !body.name) {
		return json({ error: 'id and name are required' }, { status: 400 });
	}

	await createStatus({ ...body, projectId: params.id });
	return json({ ok: true }, { status: 201 });
};
