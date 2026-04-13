import { getAllProjects } from '$lib/server/db/queries/projects';
import { getTasksByProject } from '$lib/server/db/queries/tasks';
import { getMilestonesByProject } from '$lib/server/db/queries/milestones';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	const projects = await getAllProjects();

	const projectSummaries = await Promise.all(
		projects.map(async (project) => {
			const tasks = await getTasksByProject(project.id);
			const milestones = await getMilestonesByProject(project.id);

			const totalTasks = tasks.length;
			const completedTasks = tasks.filter((t) => t.status?.isClosed === true).length;
			const openMilestones = milestones.filter((m) => m.status === 'open').length;

			return {
				id: project.id,
				name: project.name,
				status: project.status,
				description: project.description,
				totalTasks,
				completedTasks,
				openMilestones,
				updatedAt: project.updatedAt
			};
		})
	);

	return { projectSummaries };
};
