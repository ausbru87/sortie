/**
 * Migration script — imports tasks from the prj_rebuild project.json into sortie.
 * Run: npx tsx src/lib/server/db/migrate-from-hangar.ts
 *
 * Reads: ../project.json (the original task data)
 * Writes: data/sortie.db (must have schema pushed first: npm run db:push)
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import * as schema from './schema';
import * as relations from './relations';

const DB_PATH = process.env.DATABASE_PATH || resolve(process.cwd(), 'data', 'sortie.db');
const PROJECT_JSON = resolve(process.cwd(), '..', 'project.json');

const sqlite = new Database(DB_PATH);
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('foreign_keys = ON');
const db = drizzle(sqlite, { schema: { ...schema, ...relations } });

const projectRaw = readFileSync(PROJECT_JSON, 'utf-8');
const project = JSON.parse(projectRaw);

console.log(`Migrating from ${PROJECT_JSON}`);
console.log(`  Title: ${project.title}`);
console.log(`  Phases: ${project.phases.length}`);
console.log(`  Columns: ${project.columns.length}`);
console.log(`  Tags: ${project.tags.length}`);
console.log(`  Tasks: ${project.tasks.length}`);

// Clear existing data
sqlite.exec('PRAGMA foreign_keys = OFF');
for (const table of ['task_blockers', 'task_comments', 'task_labels', 'tasks', 'labels', 'milestones', 'statuses', 'projects']) {
	sqlite.exec(`DELETE FROM ${table}`);
}
sqlite.exec('PRAGMA foreign_keys = ON');

// 1. Create the project
const projectId = 'prj-rebuild';
db.insert(schema.projects).values({
	id: projectId,
	name: project.title,
	description: 'NixOS homelab rebuild — migrated from project.json',
	status: 'active'
}).run();
console.log('  Created project: prj-rebuild');

// 2. Create statuses from columns
const statusMap = new Map<string, string>();
const statusClosedNames = new Set(['done']);

for (let i = 0; i < project.columns.length; i++) {
	const col = project.columns[i];
	const id = `status-${col.replace(/\s+/g, '-').toLowerCase()}`;
	const isClosed = statusClosedNames.has(col);
	db.insert(schema.statuses).values({
		id,
		projectId,
		name: col,
		sortOrder: i,
		isClosed
	}).run();
	statusMap.set(col, id);
}
console.log(`  Created ${statusMap.size} statuses`);

// 3. Create milestones from phases
const milestoneMap = new Map<string, string>();

for (let i = 0; i < project.phases.length; i++) {
	const phase = project.phases[i];
	const id = `ms-${i}`;
	db.insert(schema.milestones).values({
		id,
		projectId,
		name: phase,
		sortOrder: i,
		status: 'open'
	}).run();
	milestoneMap.set(phase, id);
}
console.log(`  Created ${milestoneMap.size} milestones`);

// 4. Create labels from tags
const labelMap = new Map<string, string>();
const labelColors: Record<string, string> = {
	nixos: '#7eb8da',
	networking: '#d4a5f5',
	storage: '#f5a623',
	coder: '#58a6ff',
	media: '#f778ba',
	backup: '#8b949e',
	security: '#f85149',
	dns: '#79c0ff',
	monitoring: '#56d364',
	iac: '#d2a8ff',
	coolify: '#00e8c6',
	'home-automation': '#ffa657',
	hardware: '#8b949e',
	plex: '#e5a00d',
	seerr: '#a371f7',
	ansible: '#ee0000',
	galaxy: '#f0883e'
};

for (const tag of project.tags) {
	const id = `label-${tag}`;
	db.insert(schema.labels).values({
		id,
		projectId,
		name: tag,
		color: labelColors[tag] || null
	}).run();
	labelMap.set(tag, id);
}
console.log(`  Created ${labelMap.size} labels`);

// 5. Import tasks
let taskCount = 0;
let labelCount = 0;
let commentCount = 0;
let blockerCount = 0;

for (const t of project.tasks) {
	const statusId = statusMap.get(t.status) || statusMap.get('backlog') || null;
	const milestoneId = milestoneMap.get(t.phase) || null;
	const resourceRef = t.host ? `hangar:${t.host}` : null;

	db.insert(schema.tasks).values({
		id: t.id,
		projectId,
		title: t.title,
		statusId,
		milestoneId,
		priority: t.priority || null,
		description: t.description || '',
		closure: t.closure || '',
		dueDate: null,
		resourceRef,
		createdAt: t.created || new Date().toISOString()
	}).run();
	taskCount++;

	// Labels (tags)
	for (const tag of t.tags || []) {
		const labelId = labelMap.get(tag);
		if (labelId) {
			db.insert(schema.taskLabels).values({ taskId: t.id, labelId }).run();
			labelCount++;
		}
	}

	// Comments
	for (const comment of t.comments || []) {
		const match = comment.match(/^\[(\d{4}-\d{2}-\d{2})\]\s*(.*)/s);
		const createdAt = match ? match[1] : t.created;
		const body = match ? match[2] : comment;
		db.insert(schema.taskComments).values({ taskId: t.id, body, createdAt }).run();
		commentCount++;
	}
}

// 6. Import blockers (second pass — all tasks exist now)
for (const t of project.tasks) {
	for (const blockedBy of t.blockedBy || []) {
		const exists = project.tasks.some((bt: any) => bt.id === blockedBy);
		if (exists) {
			db.insert(schema.taskBlockers).values({ taskId: t.id, blockedBy }).run();
			blockerCount++;
		}
	}
}

console.log(`  tasks: ${taskCount}, labels: ${labelCount}, comments: ${commentCount}, blockers: ${blockerCount}`);
console.log('Migration complete.');
sqlite.close();
