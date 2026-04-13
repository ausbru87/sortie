import { eq, sql } from 'drizzle-orm';
import { db } from '../index';
import { statuses } from '../schema';

export async function getStatusesByProject(projectId: string) {
	return db.query.statuses.findMany({
		where: eq(statuses.projectId, projectId),
		orderBy: (s, { asc }) => [asc(s.sortOrder)]
	});
}

export async function getStatusById(id: string) {
	return db.query.statuses.findFirst({
		where: eq(statuses.id, id)
	});
}

export async function createStatus(data: typeof statuses.$inferInsert) {
	return db.insert(statuses).values(data).run();
}

export async function updateStatus(id: string, data: Partial<Omit<typeof statuses.$inferInsert, 'id'>>) {
	return db
		.update(statuses)
		.set(data)
		.where(eq(statuses.id, id))
		.run();
}

export async function deleteStatus(id: string) {
	return db.delete(statuses).where(eq(statuses.id, id)).run();
}
