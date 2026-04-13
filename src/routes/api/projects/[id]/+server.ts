import { json, error } from '@sveltejs/kit';
import { getProjectById, updateProject, deleteProject } from '$lib/server/db/queries/projects';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params }) => {
	const project = await getProjectById(params.id);
	if (!project) throw error(404, { message: `Project not found: ${params.id}` });
	return json({ project });
};

export const PATCH: RequestHandler = async ({ params, request }) => {
	const existing = await getProjectById(params.id);
	if (!existing) throw error(404, { message: `Project not found: ${params.id}` });

	const updates = await request.json();
	await updateProject(params.id, updates);
	const project = await getProjectById(params.id);
	return json({ ok: true, project });
};

export const DELETE: RequestHandler = async ({ params }) => {
	const existing = await getProjectById(params.id);
	if (!existing) throw error(404, { message: `Project not found: ${params.id}` });

	await deleteProject(params.id);
	return json({ ok: true });
};
