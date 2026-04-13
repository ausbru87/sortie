import { getAllProjects } from '$lib/server/db/queries/projects';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async () => {
	const projects = await getAllProjects();

	return {
		projects: projects.map((p) => ({
			id: p.id,
			name: p.name,
			status: p.status
		}))
	};
};
