/**
 * Example seed -- populates the database with a sample project.
 * Run: npm run db:seed
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { resolve } from 'node:path';
import * as schema from './schema';
import * as relations from './relations';

const dbPath = process.env.DATABASE_PATH || resolve(process.cwd(), 'data', 'sortie.db');

const sqlite = new Database(dbPath);
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('foreign_keys = ON');
const db = drizzle(sqlite, { schema: { ...schema, ...relations } });

console.log('Seeding database...');

sqlite.exec('PRAGMA foreign_keys = OFF');

// Clear all tables in dependency order
const tables = [
	'task_blockers', 'task_comments', 'task_labels', 'tasks',
	'labels', 'statuses', 'milestones', 'projects'
];
for (const table of tables) {
	sqlite.exec(`DELETE FROM ${table}`);
}

sqlite.exec('PRAGMA foreign_keys = ON');

// ── Project ────────────────────────────────────────────────────────
const PROJECT_ID = 'example';

db.insert(schema.projects).values({
	id: PROJECT_ID,
	name: 'Example Project',
	description: 'A sample project demonstrating sortie features -- milestones, statuses, labels, blockers, and comments.',
	status: 'active'
}).run();
console.log('  projects: 1');

// ── Milestones ─────────────────────────────────────────────────────
const MILESTONES = [
	{ id: 'ms-planning', projectId: PROJECT_ID, name: 'Planning', description: 'Requirements gathering and architecture decisions', sortOrder: 0, status: 'open', dueDate: '2026-05-01' },
	{ id: 'ms-development', projectId: PROJECT_ID, name: 'Development', description: 'Core implementation sprint', sortOrder: 1, status: 'open', dueDate: '2026-06-15' },
	{ id: 'ms-launch', projectId: PROJECT_ID, name: 'Launch', description: 'Final testing, docs, and deployment', sortOrder: 2, status: 'open', dueDate: '2026-07-01' }
];

for (const m of MILESTONES) {
	db.insert(schema.milestones).values(m).run();
}
console.log(`  milestones: ${MILESTONES.length}`);

// ── Statuses ───────────────────────────────────────────────────────
const STATUSES = [
	{ id: 'st-backlog', projectId: PROJECT_ID, name: 'Backlog', sortOrder: 0, isClosed: false },
	{ id: 'st-progress', projectId: PROJECT_ID, name: 'In Progress', sortOrder: 1, isClosed: false },
	{ id: 'st-review', projectId: PROJECT_ID, name: 'Review', sortOrder: 2, isClosed: false },
	{ id: 'st-done', projectId: PROJECT_ID, name: 'Done', sortOrder: 3, isClosed: true }
];

for (const s of STATUSES) {
	db.insert(schema.statuses).values(s).run();
}
console.log(`  statuses: ${STATUSES.length}`);

// ── Labels ─────────────────────────────────────────────────────────
const LABELS = [
	{ id: 'lb-bug', projectId: PROJECT_ID, name: 'bug', color: '#e5534b' },
	{ id: 'lb-feature', projectId: PROJECT_ID, name: 'feature', color: '#539bf5' },
	{ id: 'lb-docs', projectId: PROJECT_ID, name: 'docs', color: '#57ab5a' },
	{ id: 'lb-urgent', projectId: PROJECT_ID, name: 'urgent', color: '#cc6b2c' }
];

for (const l of LABELS) {
	db.insert(schema.labels).values(l).run();
}
console.log(`  labels: ${LABELS.length}`);

// ── Tasks ──────────────────────────────────────────────────────────
const TASKS = [
	{
		id: 'task-01',
		projectId: PROJECT_ID,
		title: 'Define project requirements and scope',
		statusId: 'st-done',
		milestoneId: 'ms-planning',
		priority: 'p0',
		description: 'Draft the initial requirements document covering all major features, constraints, and success criteria.',
		closure: 'Requirements doc finalized and approved by stakeholders.',
		dueDate: '2026-04-20'
	},
	{
		id: 'task-02',
		projectId: PROJECT_ID,
		title: 'Design database schema',
		statusId: 'st-done',
		milestoneId: 'ms-planning',
		priority: 'p0',
		description: 'Create the ERD and define all tables, relationships, and indexes for the application database.',
		closure: 'Schema implemented with Drizzle ORM migrations.',
		dueDate: '2026-04-25'
	},
	{
		id: 'task-03',
		projectId: PROJECT_ID,
		title: 'Set up CI/CD pipeline',
		statusId: 'st-review',
		milestoneId: 'ms-development',
		priority: 'p1',
		description: 'Configure GitHub Actions for lint, test, build, and deploy stages. Include preview environments for PRs.',
		dueDate: '2026-05-10'
	},
	{
		id: 'task-04',
		projectId: PROJECT_ID,
		title: 'Implement REST API endpoints',
		statusId: 'st-progress',
		milestoneId: 'ms-development',
		priority: 'p0',
		description: 'Build all CRUD endpoints for projects, tasks, milestones, labels. Include proper error handling and validation.',
		dueDate: '2026-05-20'
	},
	{
		id: 'task-05',
		projectId: PROJECT_ID,
		title: 'Build kanban board UI',
		statusId: 'st-progress',
		milestoneId: 'ms-development',
		priority: 'p0',
		description: 'Create the drag-and-drop kanban board with configurable columns based on project statuses.',
		dueDate: '2026-05-25'
	},
	{
		id: 'task-06',
		projectId: PROJECT_ID,
		title: 'Add dark/light theme support',
		statusId: 'st-backlog',
		milestoneId: 'ms-development',
		priority: 'p2',
		description: 'Implement theme switching with Dark, Light, and Andromeda color schemes. Persist preference in localStorage.'
	},
	{
		id: 'task-07',
		projectId: PROJECT_ID,
		title: 'Fix milestone progress calculation',
		statusId: 'st-backlog',
		milestoneId: 'ms-development',
		priority: 'p1',
		description: 'The milestone progress bar does not account for tasks in the "Review" status. Should count all non-backlog tasks as in-progress.'
	},
	{
		id: 'task-08',
		projectId: PROJECT_ID,
		title: 'Write user documentation',
		statusId: 'st-backlog',
		milestoneId: 'ms-launch',
		priority: 'p1',
		description: 'Create comprehensive docs covering setup, configuration, API reference, and daily usage workflows.'
	},
	{
		id: 'task-09',
		projectId: PROJECT_ID,
		title: 'Performance testing and optimization',
		statusId: 'st-backlog',
		milestoneId: 'ms-launch',
		priority: 'p2',
		description: 'Load test the API with 1000+ tasks per project. Optimize queries and add indexes where needed.'
	},
	{
		id: 'task-10',
		projectId: PROJECT_ID,
		title: 'Deploy to production',
		statusId: 'st-backlog',
		milestoneId: 'ms-launch',
		priority: 'p0',
		description: 'Set up the production environment with Docker, configure reverse proxy, SSL, and monitoring.',
		dueDate: '2026-07-01'
	}
];

for (const t of TASKS) {
	db.insert(schema.tasks).values(t).run();
}
console.log(`  tasks: ${TASKS.length}`);

// ── Task Labels ────────────────────────────────────────────────────
const TASK_LABELS = [
	{ taskId: 'task-03', labelId: 'lb-feature' },
	{ taskId: 'task-04', labelId: 'lb-feature' },
	{ taskId: 'task-05', labelId: 'lb-feature' },
	{ taskId: 'task-06', labelId: 'lb-feature' },
	{ taskId: 'task-07', labelId: 'lb-bug' },
	{ taskId: 'task-07', labelId: 'lb-urgent' },
	{ taskId: 'task-08', labelId: 'lb-docs' },
	{ taskId: 'task-09', labelId: 'lb-feature' },
	{ taskId: 'task-10', labelId: 'lb-feature' },
	{ taskId: 'task-10', labelId: 'lb-urgent' }
];

for (const tl of TASK_LABELS) {
	db.insert(schema.taskLabels).values(tl).run();
}
console.log(`  task_labels: ${TASK_LABELS.length}`);

// ── Task Comments ──────────────────────────────────────────────────
const TASK_COMMENTS = [
	{ taskId: 'task-01', body: 'Initial draft shared in the team channel. Please review by end of week.', author: 'alice' },
	{ taskId: 'task-01', body: 'Looks good overall. Added a few comments about the auth requirements.', author: 'bob' },
	{ taskId: 'task-04', body: 'Starting with the projects and tasks endpoints. Will tackle milestones next.', author: 'alice' },
	{ taskId: 'task-05', body: 'Evaluating drag-and-drop libraries -- leaning toward native HTML5 DnD for simplicity.', author: 'alice' },
	{ taskId: 'task-07', body: 'Reproduced on the staging environment. The query only checks for is_closed status.', author: 'bob' },
	{ taskId: 'task-10', body: 'Need to finalize the Docker Compose setup before this can begin.', author: 'alice' }
];

for (const c of TASK_COMMENTS) {
	db.insert(schema.taskComments).values(c).run();
}
console.log(`  task_comments: ${TASK_COMMENTS.length}`);

// ── Task Blockers ──────────────────────────────────────────────────
const TASK_BLOCKERS = [
	{ taskId: 'task-04', blockedBy: 'task-02' },  // API endpoints blocked by schema design
	{ taskId: 'task-05', blockedBy: 'task-04' },  // Kanban UI blocked by API
	{ taskId: 'task-08', blockedBy: 'task-04' },  // Docs blocked by API (need stable endpoints)
	{ taskId: 'task-09', blockedBy: 'task-04' },  // Perf testing blocked by API
	{ taskId: 'task-10', blockedBy: 'task-03' },  // Deploy blocked by CI/CD
	{ taskId: 'task-10', blockedBy: 'task-09' }   // Deploy blocked by perf testing
];

for (const b of TASK_BLOCKERS) {
	db.insert(schema.taskBlockers).values(b).run();
}
console.log(`  task_blockers: ${TASK_BLOCKERS.length}`);

console.log('Seed complete.');
sqlite.close();
