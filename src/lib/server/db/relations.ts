import { relations } from 'drizzle-orm';
import {
	projects,
	milestones,
	statuses,
	labels,
	tasks,
	taskLabels,
	taskComments,
	taskBlockers
} from './schema';

// ── projects ───────────────────────────────────────────────────────
export const projectsRelations = relations(projects, ({ many }) => ({
	milestones: many(milestones),
	statuses: many(statuses),
	labels: many(labels),
	tasks: many(tasks)
}));

// ── milestones ─────────────────────────────────────────────────────
export const milestonesRelations = relations(milestones, ({ one, many }) => ({
	project: one(projects, { fields: [milestones.projectId], references: [projects.id] }),
	tasks: many(tasks)
}));

// ── statuses ───────────────────────────────────────────────────────
export const statusesRelations = relations(statuses, ({ one, many }) => ({
	project: one(projects, { fields: [statuses.projectId], references: [projects.id] }),
	tasks: many(tasks)
}));

// ── labels ─────────────────────────────────────────────────────────
export const labelsRelations = relations(labels, ({ one, many }) => ({
	project: one(projects, { fields: [labels.projectId], references: [projects.id] }),
	taskLabels: many(taskLabels)
}));

// ── tasks ──────────────────────────────────────────────────────────
export const tasksRelations = relations(tasks, ({ one, many }) => ({
	project: one(projects, { fields: [tasks.projectId], references: [projects.id] }),
	status: one(statuses, { fields: [tasks.statusId], references: [statuses.id] }),
	milestone: one(milestones, { fields: [tasks.milestoneId], references: [milestones.id] }),
	labels: many(taskLabels),
	comments: many(taskComments),
	blockers: many(taskBlockers, { relationName: 'taskBlockers' }),
	blocking: many(taskBlockers, { relationName: 'blockerOf' })
}));

// ── task_labels ────────────────────────────────────────────────────
export const taskLabelsRelations = relations(taskLabels, ({ one }) => ({
	task: one(tasks, { fields: [taskLabels.taskId], references: [tasks.id] }),
	label: one(labels, { fields: [taskLabels.labelId], references: [labels.id] })
}));

// ── task_comments ──────────────────────────────────────────────────
export const taskCommentsRelations = relations(taskComments, ({ one }) => ({
	task: one(tasks, { fields: [taskComments.taskId], references: [tasks.id] })
}));

// ── task_blockers ──────────────────────────────────────────────────
export const taskBlockersRelations = relations(taskBlockers, ({ one }) => ({
	task: one(tasks, { fields: [taskBlockers.taskId], references: [tasks.id], relationName: 'taskBlockers' }),
	blocker: one(tasks, { fields: [taskBlockers.blockedBy], references: [tasks.id], relationName: 'blockerOf' })
}));
