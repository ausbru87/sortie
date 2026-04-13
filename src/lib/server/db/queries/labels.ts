import { eq } from 'drizzle-orm';
import { db } from '../index';
import { labels } from '../schema';

export async function getLabelsByProject(projectId: string) {
	return db.query.labels.findMany({
		where: eq(labels.projectId, projectId),
		orderBy: (l, { asc }) => [asc(l.name)]
	});
}

export async function createLabel(data: typeof labels.$inferInsert) {
	return db.insert(labels).values(data).run();
}

export async function updateLabel(id: string, data: Partial<Omit<typeof labels.$inferInsert, 'id'>>) {
	return db
		.update(labels)
		.set(data)
		.where(eq(labels.id, id))
		.run();
}

export async function deleteLabel(id: string) {
	return db.delete(labels).where(eq(labels.id, id)).run();
}
