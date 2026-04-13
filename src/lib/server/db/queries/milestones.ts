import { eq, sql, count } from 'drizzle-orm';
import { db } from '../index';
import { milestones, tasks } from '../schema';

export async function getMilestonesByProject(projectId: string) {
	const ms = await db.query.milestones.findMany({
		where: eq(milestones.projectId, projectId),
		with: { tasks: true },
		orderBy: (m, { asc }) => [asc(m.sortOrder)]
	});

	return ms.map((m) => ({
		...m,
		taskCount: m.tasks.length,
		tasks: undefined
	}));
}

export async function getMilestoneById(id: string) {
	return db.query.milestones.findFirst({
		where: eq(milestones.id, id),
		with: { tasks: true }
	});
}

export async function createMilestone(data: typeof milestones.$inferInsert) {
	return db.insert(milestones).values(data).run();
}

export async function updateMilestone(id: string, data: Partial<Omit<typeof milestones.$inferInsert, 'id'>>) {
	return db
		.update(milestones)
		.set({ ...data, updatedAt: sql`(datetime('now'))` })
		.where(eq(milestones.id, id))
		.run();
}

export async function deleteMilestone(id: string) {
	return db.delete(milestones).where(eq(milestones.id, id)).run();
}
