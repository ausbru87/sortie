import { eq, sql } from 'drizzle-orm';
import { db } from '../index';
import { projects } from '../schema';

export async function getAllProjects() {
	return db.query.projects.findMany({
		orderBy: (p, { desc }) => [desc(p.updatedAt)]
	});
}

export async function getProjectById(id: string) {
	return db.query.projects.findFirst({
		where: eq(projects.id, id),
		with: {
			milestones: { orderBy: (m, { asc }) => [asc(m.sortOrder)] },
			statuses: { orderBy: (s, { asc }) => [asc(s.sortOrder)] },
			labels: { orderBy: (l, { asc }) => [asc(l.name)] }
		}
	});
}

export async function createProject(data: typeof projects.$inferInsert) {
	return db.insert(projects).values(data).run();
}

export async function updateProject(id: string, data: Partial<Omit<typeof projects.$inferInsert, 'id'>>) {
	return db
		.update(projects)
		.set({ ...data, updatedAt: sql`(datetime('now'))` })
		.where(eq(projects.id, id))
		.run();
}

export async function deleteProject(id: string) {
	return db.delete(projects).where(eq(projects.id, id)).run();
}
