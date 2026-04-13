import { json, error } from '@sveltejs/kit';
import { getProjectById } from '$lib/server/db/queries/projects';
import { getMilestonesByProject, createMilestone } from '$lib/server/db/queries/milestones';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params }) => {
	const project = await getProjectById(params.id);
	if (!project) throw error(404, { message: `Project not found: ${params.id}` });

	const milestones = await getMilestonesByProject(params.id);
	return json({ milestones });
};

export const POST: RequestHandler = async ({ params, request }) => {
	const project = await getProjectById(params.id);
	if (!project) throw error(404, { message: `Project not found: ${params.id}` });

	const body = await request.json();
	if (!body.id || !body.name) {
		return json({ error: 'id and name are required' }, { status: 400 });
	}

	await createMilestone({ ...body, projectId: params.id });
	return json({ ok: true }, { status: 201 });
};
