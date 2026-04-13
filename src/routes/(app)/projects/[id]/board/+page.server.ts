import { error } from '@sveltejs/kit';
import { getProjectById } from '$lib/server/db/queries/projects';
import { getTasksByProject } from '$lib/server/db/queries/tasks';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => {
	const project = await getProjectById(params.id);
	if (!project) throw error(404, { message: `Project not found: ${params.id}` });

	const tasks = await getTasksByProject(params.id);

	return {
		project: {
			id: project.id,
			name: project.name,
			status: project.status,
			description: project.description,
			statuses: project.statuses,
			milestones: project.milestones,
			labels: project.labels
		},
		tasks
	};
};
