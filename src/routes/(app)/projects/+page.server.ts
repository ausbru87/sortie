import { getAllProjects } from '$lib/server/db/queries/projects';
import { getTasksByProject } from '$lib/server/db/queries/tasks';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	const projects = await getAllProjects();

	const projectList = await Promise.all(
		projects.map(async (project) => {
			const tasks = await getTasksByProject(project.id);
			return {
				id: project.id,
				name: project.name,
				status: project.status,
				description: project.description,
				taskCount: tasks.length,
				createdAt: project.createdAt,
				updatedAt: project.updatedAt
			};
		})
	);

	return { projectList };
};
