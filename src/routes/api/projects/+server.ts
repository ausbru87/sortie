import { json } from '@sveltejs/kit';
import { getAllProjects, createProject } from '$lib/server/db/queries/projects';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async () => {
	const projects = await getAllProjects();
	return json({ projects });
};

export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json();
	if (!body.id || !body.name) {
		return json({ error: 'id and name are required' }, { status: 400 });
	}
	await createProject(body);
	return json({ ok: true }, { status: 201 });
};
