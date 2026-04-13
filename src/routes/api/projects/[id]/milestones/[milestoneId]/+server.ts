import { json, error } from '@sveltejs/kit';
import { getMilestoneById, updateMilestone, deleteMilestone } from '$lib/server/db/queries/milestones';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params }) => {
	const milestone = await getMilestoneById(params.milestoneId);
	if (!milestone) throw error(404, { message: `Milestone not found: ${params.milestoneId}` });
	return json({ milestone });
};

export const PATCH: RequestHandler = async ({ params, request }) => {
	const existing = await getMilestoneById(params.milestoneId);
	if (!existing) throw error(404, { message: `Milestone not found: ${params.milestoneId}` });

	const updates = await request.json();
	await updateMilestone(params.milestoneId, updates);
	const milestone = await getMilestoneById(params.milestoneId);
	return json({ ok: true, milestone });
};

export const DELETE: RequestHandler = async ({ params }) => {
	const existing = await getMilestoneById(params.milestoneId);
	if (!existing) throw error(404, { message: `Milestone not found: ${params.milestoneId}` });

	await deleteMilestone(params.milestoneId);
	return json({ ok: true });
};
