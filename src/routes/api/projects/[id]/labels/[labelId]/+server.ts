import { json, error } from '@sveltejs/kit';
import { getLabelsByProject, updateLabel, deleteLabel } from '$lib/server/db/queries/labels';
import { db } from '$lib/server/db/index';
import { labels } from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';
import type { RequestHandler } from './$types';

async function getLabelById(id: string) {
	return db.query.labels.findFirst({ where: eq(labels.id, id) });
}

export const PATCH: RequestHandler = async ({ params, request }) => {
	const existing = await getLabelById(params.labelId);
	if (!existing) throw error(404, { message: `Label not found: ${params.labelId}` });

	const updates = await request.json();
	await updateLabel(params.labelId, updates);
	const label = await getLabelById(params.labelId);
	return json({ ok: true, label });
};

export const DELETE: RequestHandler = async ({ params }) => {
	const existing = await getLabelById(params.labelId);
	if (!existing) throw error(404, { message: `Label not found: ${params.labelId}` });

	await deleteLabel(params.labelId);
	return json({ ok: true });
};
