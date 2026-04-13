import { sqliteTable, text, integer, primaryKey } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// ── projects ───────────────────────────────────────────────────────
export const projects = sqliteTable('projects', {
	id: text('id').primaryKey(),
	name: text('name').notNull(),
	description: text('description'),
	status: text('status').notNull().default('active'), // active | archived
	createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
	updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`)
});

// ── milestones ─────────────────────────────────────────────────────
export const milestones = sqliteTable('milestones', {
	id: text('id').primaryKey(),
	projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
	name: text('name').notNull(),
	description: text('description'),
	sortOrder: integer('sort_order'),
	status: text('status').notNull().default('open'), // open | closed
	dueDate: text('due_date'),
	createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
	updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`)
});

// ── statuses ───────────────────────────────────────────────────────
export const statuses = sqliteTable('statuses', {
	id: text('id').primaryKey(),
	projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
	name: text('name').notNull(),
	sortOrder: integer('sort_order'),
	isClosed: integer('is_closed', { mode: 'boolean' }).notNull().default(false),
	createdAt: text('created_at').notNull().default(sql`(datetime('now'))`)
});

// ── labels ─────────────────────────────────────────────────────────
export const labels = sqliteTable('labels', {
	id: text('id').primaryKey(),
	projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
	name: text('name').notNull(),
	color: text('color')
});

// ── tasks ──────────────────────────────────────────────────────────
export const tasks = sqliteTable('tasks', {
	id: text('id').primaryKey(),
	projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
	title: text('title').notNull(),
	statusId: text('status_id').references(() => statuses.id),
	milestoneId: text('milestone_id').references(() => milestones.id, { onDelete: 'set null' }),
	priority: text('priority'), // p0 | p1 | p2 | p3
	description: text('description').default(''),
	closure: text('closure').default(''),
	dueDate: text('due_date'),
	resourceRef: text('resource_ref'),
	createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
	updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`)
});

// ── task_labels ────────────────────────────────────────────────────
export const taskLabels = sqliteTable(
	'task_labels',
	{
		taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
		labelId: text('label_id').notNull().references(() => labels.id, { onDelete: 'cascade' })
	},
	(table) => [primaryKey({ columns: [table.taskId, table.labelId] })]
);

// ── task_comments ──────────────────────────────────────────────────
export const taskComments = sqliteTable('task_comments', {
	id: integer('id').primaryKey({ autoIncrement: true }),
	taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
	body: text('body').notNull(),
	author: text('author'),
	createdAt: text('created_at').notNull().default(sql`(datetime('now'))`)
});

// ── task_blockers ──────────────────────────────────────────────────
export const taskBlockers = sqliteTable(
	'task_blockers',
	{
		taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
		blockedBy: text('blocked_by').notNull().references(() => tasks.id, { onDelete: 'cascade' })
	},
	(table) => [primaryKey({ columns: [table.taskId, table.blockedBy] })]
);
