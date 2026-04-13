import { json, error } from '@sveltejs/kit';
import { getStatusById, updateStatus, deleteStatus } from '$lib/server/db/queries/statuses';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params }) => {
	const status = await getStatusById(params.statusId);
	if (!status) throw error(404, { message: `Status not found: ${params.statusId}` });
	return json({ status });
};

export const PATCH: RequestHandler = async ({ params, request }) => {
	const existing = await getStatusById(params.statusId);
	if (!existing) throw error(404, { message: `Status not found: ${params.statusId}` });

	const updates = await request.json();
	await updateStatus(params.statusId, updates);
	const status = await getStatusById(params.statusId);
	return json({ ok: true, status });
};

export const DELETE: RequestHandler = async ({ params }) => {
	const existing = await getStatusById(params.statusId);
	if (!existing) throw error(404, { message: `Status not found: ${params.statusId}` });

	await deleteStatus(params.statusId);
	return json({ ok: true });
};
