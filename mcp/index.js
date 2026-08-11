#!/usr/bin/env node
// MCP server exposing the Project Tracker v1 API as tools and resources.
//
// Transport is stdio, so NOTHING may be written to stdout except protocol
// frames -- every diagnostic here goes to stderr via console.error. A stray
// console.log would corrupt the session.
//
// Configuration (environment):
//   TRACKER_URL         base URL of the tracker (default http://localhost:4173).
//                       Accepts either the origin or the /api/v1 base.
//   TRACKER_TOKEN       bearer token, if the tracker runs with API_TOKEN set.
//   TRACKER_TIMEOUT_MS  per-request timeout (default 15000).

import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { TrackerClient, TrackerApiError } from './client.js';

const TRACKER_URL = process.env.TRACKER_URL || 'http://localhost:4173';
const TRACKER_TOKEN = process.env.TRACKER_TOKEN || '';
const TIMEOUT_MS = Number(process.env.TRACKER_TIMEOUT_MS || 15000);

const client = new TrackerClient({
  baseUrl: TRACKER_URL,
  token: TRACKER_TOKEN,
  timeoutMs: TIMEOUT_MS,
});

// ---------------------------------------------------------------------------
// Result helpers
// ---------------------------------------------------------------------------

const asText = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});

/**
 * Turn a thrown error into a tool error the model can act on. Returning
 * isError rather than throwing keeps the session alive and lets the model
 * correct itself -- validation failures come back with the offending fields.
 */
const asError = (err) => ({
  isError: true,
  content: [{
    type: 'text',
    text: err instanceof TrackerApiError ? err.toAgentMessage() : `unexpected error: ${err.message}`,
  }],
});

/** Wrap a handler so no exception escapes as a protocol-level fault. */
const handler = (fn) => async (args) => {
  try {
    return await fn(args || {});
  } catch (err) {
    if (!(err instanceof TrackerApiError)) console.error('[mcp] unexpected:', err);
    return asError(err);
  }
};

// Strip undefined so a PATCH only sends the fields the caller actually set.
const defined = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

// ---------------------------------------------------------------------------
// Shared schema fragments
// ---------------------------------------------------------------------------

const slugArg = z.string().describe('Project slug, e.g. "my-project". Use list_projects to find the real ones.');
const ifMatchArg = z.string().optional().describe(
  'Optional ETag from a previous read. If the project changed since, the write fails with precondition_failed instead of overwriting.'
);

const TASK_STATUS = z.enum(['todo', 'in_progress', 'blocked', 'done', 'cancelled']);
const PRIORITY = z.enum(['low', 'medium', 'high']);
const RISK_STATUS = z.enum(['open', 'mitigating', 'closed']);

const subtaskShape = z.object({
  text: z.string().min(1).max(500)
    .describe('One-line title. Whitespace runs are collapsed on write.'),
  notes: z.string().max(2000).optional()
    .describe('Optional longer detail that does not belong in the title.'),
  done: z.boolean().optional(),
}).describe('A checklist item: a one-line title plus optional detail. Ids are assigned by the server.');

const server = new McpServer(
  { name: 'project-tracker', version: '1.0.0' },
  {
    instructions: [
      'Tools for a self-hosted multi-project task tracker.',
      '',
      'Typical flow: list_projects to find a slug, then get_project_state for a full',
      'picture, or list_tasks with filters for something narrower.',
      '',
      'Notes that matter:',
      '- Task ids (T1), risk ids (R1), workstream ids (WS1) and milestone ids (M1) are',
      '  per-project and assigned by the server. Never invent them.',
      '- A task\'s workstream/milestone must already exist in that project. Create the',
      '  workstream or milestone first, or pass "" for none.',
      '- Setting a task to "cancelled" requires cancelled_reason.',
      '- update_* tools are partial: send only the fields you want to change.',
      '- To avoid clobbering a concurrent edit, pass the etag from a read as if_match.',
      '- Assignees are a CLOSED roster. owner must be a registered name, or several',
      '  joined with " + ". Call list_people; register with create_person.',
      '- Tags are a CLOSED vocabulary and a task may carry at most 4. Call list_tags',
      '  to see what is allowed; register a genuinely new one with create_tag rather',
      '  than inventing it inline, which just fails validation.',
      '- To fix or collapse a tag use update_tag: a tag in use cannot be deleted, so',
      '  renaming (or merging into an existing tag) is the only way to change one.',
    ].join('\n'),
  }
);

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

server.registerTool('list_projects', {
  title: 'List projects',
  description: 'List every project with rollup stats (task total, done count, open risks, last update). Start here to find a project slug.',
  inputSchema: {
    archived: z.boolean().optional().describe('Omit for all projects. true for only archived, false for only active.'),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, handler(async ({ archived }) => {
  const { data } = await client.get('/projects', {
    query: { archived: archived === undefined ? undefined : String(archived) },
  });
  return asText(data);
}));

server.registerTool('get_overview', {
  title: 'Cross-project overview',
  description: 'One call for the state of everything: totals, per-project rollups, and what needs attention (overdue, due soon, blocked, open risks) across all projects. Use this to answer "what should I work on" or "what is slipping" without fetching each project.',
  inputSchema: {
    horizon_days: z.number().int().min(0).max(365).optional()
      .describe('How far ahead "due soon" reaches. Default 7.'),
    limit: z.number().int().min(1).max(100).optional()
      .describe('Max items per attention list. Each list also reports its true total. Default 10.'),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, handler(async ({ horizon_days, limit }) =>
  asText((await client.get('/overview', { query: defined({ horizonDays: horizon_days, limit }) })).data)));

server.registerTool('get_project', {
  title: 'Get project summary',
  description: 'Registry entry and rollup stats for one project. For the full contents use get_project_state.',
  inputSchema: { slug: slugArg },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, handler(async ({ slug }) => asText((await client.get(`/projects/${slug}`)).data)));

server.registerTool('get_project_state', {
  title: 'Get full project state',
  description: 'The entire project in one call: meta, workstreams, milestones, tasks and risks, plus an etag you can pass to write tools as if_match. Use this to understand a project before editing it.',
  inputSchema: { slug: slugArg },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, handler(async ({ slug }) => {
  const { data, etag } = await client.get(`/projects/${slug}/state`);
  return asText({ etag, ...data });
}));

server.registerTool('create_project', {
  title: 'Create project',
  description: 'Create a project. The slug is derived from the name. clone_from copies another project\'s workstreams and milestones (not its tasks or risks).',
  inputSchema: {
    name: z.string().min(1).max(300),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe('Hex colour, e.g. #7511e2.'),
    clone_from: z.string().optional().describe('Slug of an existing project to copy structure from.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}, handler(async ({ name, color, clone_from }) =>
  asText((await client.post('/projects', defined({ name, color, cloneFrom: clone_from }))).data)));

server.registerTool('update_project', {
  title: 'Update project',
  description: 'Rename, recolour or archive/unarchive a project. Partial: send only what changes.',
  inputSchema: {
    slug: slugArg,
    name: z.string().min(1).max(300).optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    archived: z.boolean().optional(),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, handler(async ({ slug, ...rest }) =>
  asText((await client.patch(`/projects/${slug}`, defined(rest))).data)));

server.registerTool('delete_project', {
  title: 'Delete project',
  description: 'Permanently delete a project, its data file and its exports. This cannot be undone — confirm with the user first.',
  inputSchema: { slug: slugArg },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
}, handler(async ({ slug }) => {
  await client.del(`/projects/${slug}`);
  return asText({ deleted: slug });
}));

server.registerTool('export_project', {
  title: 'Export project',
  description: 'Render a project as human-readable Markdown, or as CSV of tasks or risks. Good for reports and summaries.',
  inputSchema: {
    slug: slugArg,
    format: z.enum(['markdown', 'tasks.csv', 'risks.csv']).default('markdown'),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, handler(async ({ slug, format }) =>
  asText((await client.get(`/projects/${slug}/export`, { query: { format }, raw: true })).data)));

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

server.registerTool('list_tasks', {
  title: 'List tasks',
  description: 'List a project\'s tasks. All filters combine with AND. `total` is the count after filtering and before pagination.',
  inputSchema: {
    slug: slugArg,
    status: TASK_STATUS.optional(),
    priority: PRIORITY.optional(),
    workstream: z.string().optional().describe('Workstream id, e.g. WS1.'),
    milestone: z.string().optional().describe('Milestone id, e.g. M2.'),
    owner: z.string().optional().describe('Case-insensitive exact match.'),
    tag: z.string().optional().describe('Case-insensitive tag match.'),
    q: z.string().optional().describe('Case-insensitive substring search over title and notes.'),
    limit: z.number().int().min(1).max(1000).optional(),
    offset: z.number().int().min(0).optional(),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, handler(async ({ slug, ...query }) =>
  asText((await client.get(`/projects/${slug}/tasks`, { query: defined(query) })).data)));

server.registerTool('get_task', {
  title: 'Get task',
  description: 'Fetch one task by id.',
  inputSchema: { slug: slugArg, task_id: z.string().describe('e.g. T12') },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, handler(async ({ slug, task_id }) =>
  asText((await client.get(`/projects/${slug}/tasks/${task_id}`)).data)));

server.registerTool('create_task', {
  title: 'Create task',
  description: 'Create a task. Only title is required; status defaults to todo, priority to medium, owner to TBD. workstream and milestone must already exist in this project.',
  inputSchema: {
    slug: slugArg,
    title: z.string().min(1).max(500),
    workstream: z.string().optional().describe('Existing workstream id, or "" for none.'),
    milestone: z.string().optional().describe('Existing milestone id, or "" for none.'),
    owner: z.string().max(200).optional()
      .describe('A registered assignee, or several joined with " + ". Must exist in the roster (list_people); "" means unassigned. Stored in a canonical sorted order.'),
    due: z.string().optional().describe('ISO date YYYY-MM-DD, or "" for none.'),
    priority: PRIORITY.optional(),
    status: TASK_STATUS.optional(),
    cancelled_reason: z.string().optional().describe('Required if status is "cancelled".'),
    notes: z.string().max(20000).optional().describe('Markdown.'),
    tags: z.array(z.string()).optional(),
    subtasks: z.array(subtaskShape).max(500).optional(),
    if_match: ifMatchArg,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}, handler(async ({ slug, if_match, cancelled_reason, ...rest }) =>
  asText((await client.post(`/projects/${slug}/tasks`,
    defined({ ...rest, cancelledReason: cancelled_reason }), { ifMatch: if_match })).data)));

server.registerTool('update_task', {
  title: 'Update task',
  description: 'Partially update a task — send only the fields that change. Setting status to "cancelled" requires cancelled_reason; moving off cancelled clears it automatically.',
  inputSchema: {
    slug: slugArg,
    task_id: z.string().describe('e.g. T12'),
    title: z.string().min(1).max(500).optional(),
    workstream: z.string().optional(),
    milestone: z.string().optional(),
    owner: z.string().max(200).optional()
      .describe('A registered assignee, or several joined with " + ". "" clears it.'),
    due: z.string().optional().describe('ISO date YYYY-MM-DD, or "" to clear.'),
    priority: PRIORITY.optional(),
    status: TASK_STATUS.optional(),
    cancelled_reason: z.string().optional(),
    notes: z.string().max(20000).optional(),
    tags: z.array(z.string()).optional().describe('Replaces the whole tag list.'),
    subtasks: z.array(subtaskShape).max(500).optional().describe('Replaces the whole subtask list.'),
    if_match: ifMatchArg,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, handler(async ({ slug, task_id, if_match, cancelled_reason, ...rest }) =>
  asText((await client.patch(`/projects/${slug}/tasks/${task_id}`,
    defined({ ...rest, cancelledReason: cancelled_reason }), { ifMatch: if_match })).data)));

server.registerTool('move_task', {
  title: 'Move or copy a task to another project',
  description: 'Move a task to a different project, or copy it. Ids, workstreams, milestones and tags are all project-scoped, so the task is renumbered in the target, its workstream/milestone are re-pointed to a same-named one if the target has it and cleared otherwise, and tags survive only if the target knows them. The response reports everything that could not be carried over.',
  inputSchema: {
    slug: slugArg,
    task_id: z.string().describe('Task to transfer, e.g. T12.'),
    target: z.string().describe('Slug of the destination project.'),
    mode: z.enum(['move', 'copy']).default('move')
      .describe('"move" removes it from the source; "copy" leaves the original in place.'),
    if_match: ifMatchArg,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}, handler(async ({ slug, task_id, target, mode, if_match }) =>
  asText((await client.post(`/projects/${slug}/tasks/${task_id}/transfer`,
    defined({ target, mode }), { ifMatch: if_match })).data)));

server.registerTool('delete_task', {
  title: 'Delete task',
  description: 'Permanently delete a task. Prefer setting status to "cancelled" with a reason if you want to keep the record.',
  inputSchema: { slug: slugArg, task_id: z.string(), if_match: ifMatchArg },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
}, handler(async ({ slug, task_id, if_match }) => {
  await client.del(`/projects/${slug}/tasks/${task_id}`, { ifMatch: if_match });
  return asText({ deleted: task_id });
}));

server.registerTool('get_settings', {
  title: 'Read the appearance settings',
  description: 'The caller\'s accent color (per-user when multi-user auth is on) and the instance classification banner, plus the levels available. Worth checking before quoting anything from this tracker: if a banner is set, that is the marking the data carries.',
  inputSchema: {},
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
}, handler(async () => asText((await client.get('/settings')).data)));

server.registerTool('update_settings', {
  title: 'Change the appearance settings',
  description: 'Set the accent color (your account when signed in with multi-user auth) or the classification banner (admins only, instance-wide). Only the fields you pass change.',
  inputSchema: {
    accent: z.string().optional().describe('Hex color like "#2f6feb". Pass "" to reset to the default.'),
    classification_enabled: z.boolean().optional().describe('Show or hide the banner.'),
    classification_level: z.enum(['unclassified', 'cui', 'confidential', 'secret', 'top-secret']).optional(),
    classification_caveat: z.string().optional()
      .describe('Appended after "//", e.g. NOFORN. Upper-cased. Pass "" to clear.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, handler(async (a) => {
  const classification = defined({
    enabled: a.classification_enabled,
    level: a.classification_level,
    caveat: a.classification_caveat,
  });
  const patch = defined({ accent: a.accent });
  if (Object.keys(classification).length) patch.classification = classification;
  return asText((await client.patch('/settings', patch)).data);
}));

server.registerTool('list_people', {
  title: 'List assignees',
  description: 'The assignee roster with how many tasks each holds. Assignees are a CLOSED roster: a task\'s owner must be one of these names, or several joined with " + ". Check here before setting an owner.',
  inputSchema: {},
  annotations: { readOnlyHint: true, openWorldHint: true },
}, handler(async () => asText((await client.get('/people')).data)));

server.registerTool('create_person', {
  title: 'Register an assignee',
  description: 'Add someone to the roster so tasks can be assigned to them. Check list_people first — near-duplicate spellings of the same person are exactly what the roster exists to prevent.',
  inputSchema: {
    name: z.string().min(1).max(60).describe('May not contain "+", which separates multiple assignees.'),
    description: z.string().max(200).optional(),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}, handler(async ({ name, description }) =>
  asText((await client.post('/people', defined({ name, description }))).data)));

server.registerTool('delete_person', {
  title: 'Remove an assignee',
  description: 'Take someone off the roster. Refused while any task is still assigned to them, unless you pass force, which unassigns them first — a co-assignee on the same task survives.',
  inputSchema: {
    name: z.string(),
    force: z.boolean().optional().describe('Unassign them from every task, then remove them.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
}, handler(async ({ name, force }) => {
  const { data } = await client.del(`/people/${encodeURIComponent(name)}` + (force ? '?force=true' : ''));
  return asText(data || { deleted: name });
}));

server.registerTool('complete_group', {
  title: 'Complete a workstream or milestone',
  description: 'Mark a workstream or milestone complete, optionally closing the tasks still open inside it. Cancelled tasks are left as they are — cancelled is a decision, not an omission. Set status to "active" to reopen. The response reports what was closed and what is still open.',
  inputSchema: {
    slug: slugArg,
    kind: z.enum(['workstreams', 'milestones']),
    id: z.string().describe('e.g. WS1 or M2.'),
    close_tasks: z.boolean().optional()
      .describe('Also move every still-open task in it to done. Default false.'),
    status: z.enum(['active', 'complete']).optional().describe('Default "complete". Use "active" to reopen.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, handler(async ({ slug, kind, id, close_tasks, status }) =>
  asText((await client.post(`/projects/${slug}/${kind}/${id}/complete`,
    defined({ closeTasks: close_tasks, status }))).data)));

server.registerTool('list_tags', {
  title: 'List available tags',
  description: 'With a slug: the vocabulary that project may use — its own tags plus all global ones — with usage counts and which are unused or used only once. Without a slug: the global vocabulary only, with usage counted across every project. Tags are a CLOSED vocabulary, so a task can only carry tags from this list; check here before setting any.',
  inputSchema: {
    slug: z.string().optional()
      .describe('Project slug. Omit to list the global vocabulary across all projects.'),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, handler(async ({ slug }) =>
  asText((await client.get(slug ? `/projects/${slug}/tags` : '/tags')).data)));

server.registerTool('update_tag', {
  title: 'Rename, merge, re-scope or describe a tag',
  description: [
    'The tag-management operation. Four things, depending on what you pass:',
    '- rename: set new_name. Every task carrying the old name is retagged, so this is how you fix a typo — there is no other way, because a tag in use cannot be deleted.',
    '- merge: set new_name to a tag that ALREADY exists. Tasks carrying both end up with one; the old entry disappears. This is how you collapse near-duplicates.',
    '- promote: set scope to "global" on a project tag, making it available to every project. Tasks keep working unchanged. Redundant copies in other projects are cleaned up.',
    '- demote: set scope to "project" on a global tag, plus target_slug. Refused if tasks outside that project still use it.',
    'Also sets description. Use list_tags first to see what exists.',
  ].join('\n'),
  inputSchema: {
    name: z.string().describe('Current tag name.'),
    scope: z.enum(['project', 'global'])
      .describe('Where the tag lives NOW. Use current_scope semantics: "project" means it is a project tag.'),
    slug: z.string().optional().describe('Project slug. Required when scope is "project".'),
    new_name: z.string().max(40).optional()
      .describe('Rename to this. If it already exists, the two are merged.'),
    new_scope: z.enum(['project', 'global']).optional()
      .describe('"global" promotes a project tag; "project" demotes a global one.'),
    target_slug: z.string().optional()
      .describe('Which project a demoted tag lands in. Required when new_scope is "project".'),
    description: z.string().max(500).optional(),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, handler(async ({ name, scope, slug, new_name, new_scope, target_slug, description }) => {
  if (scope === 'project' && !slug) {
    return { isError: true, content: [{ type: 'text', text: 'slug is required when scope is "project".' }] };
  }
  if (new_scope === 'project' && !target_slug) {
    return { isError: true, content: [{ type: 'text', text: 'target_slug is required when demoting to project scope.' }] };
  }
  const path = scope === 'global'
    ? `/tags/${encodeURIComponent(name)}`
    : `/projects/${slug}/tags/${encodeURIComponent(name)}`;
  const body = defined({ name: new_name, description, scope: new_scope, slug: target_slug });
  return asText((await client.patch(path, body)).data);
}));

server.registerTool('create_tag', {
  title: 'Register a tag',
  description: 'Add a tag to the vocabulary so tasks can use it. Scope "global" makes it available to every project; "project" keeps it to one. Only do this for a genuinely new concept — check list_tags first, since near-duplicates are what caused tag sprawl.',
  inputSchema: {
    name: z.string().min(1).max(40).describe('Letters, digits, spaces, hyphens and underscores.'),
    scope: z.enum(['project', 'global']).describe('"global" = every project; "project" = just this one.'),
    slug: z.string().optional().describe('Project slug. Required when scope is "project".'),
    description: z.string().max(500).optional().describe('What the tag means, so it is used consistently.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}, handler(async ({ name, scope, slug, description }) => {
  if (scope === 'project' && !slug) {
    return { isError: true, content: [{ type: 'text', text: 'slug is required when scope is "project".' }] };
  }
  const path = scope === 'global' ? '/tags' : `/projects/${slug}/tags`;
  return asText((await client.post(path, defined({ name, description }))).data);
}));

server.registerTool('delete_tag', {
  title: 'Delete a tag',
  description: 'Remove a tag from the vocabulary. Refused if any task still carries it, unless you pass force. Use list_tags to see the usage count first — with force this strips the tag off every task that has it, which is not undoable.',
  inputSchema: {
    name: z.string().describe('Tag name.'),
    scope: z.enum(['project', 'global']),
    slug: z.string().optional().describe('Project slug. Required when scope is "project".'),
    force: z.boolean().optional()
      .describe('Remove the tag from every task carrying it, then delete. Without this a tag in use is refused. The tasks themselves are never deleted.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
}, handler(async ({ name, scope, slug, force }) => {
  if (scope === 'project' && !slug) {
    return { isError: true, content: [{ type: 'text', text: 'slug is required when scope is "project".' }] };
  }
  const base = scope === 'global'
    ? `/tags/${encodeURIComponent(name)}`
    : `/projects/${slug}/tags/${encodeURIComponent(name)}`;
  const { data } = await client.del(base + (force ? '?force=true' : ''));
  return asText(data || { deleted: name, scope });
}));

// ---------------------------------------------------------------------------
// Risks
// ---------------------------------------------------------------------------

server.registerTool('list_risks', {
  title: 'List risks',
  description: 'List a project\'s risk register.',
  inputSchema: {
    slug: slugArg,
    limit: z.number().int().min(1).max(1000).optional(),
    offset: z.number().int().min(0).optional(),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, handler(async ({ slug, ...query }) =>
  asText((await client.get(`/projects/${slug}/risks`, { query: defined(query) })).data)));

server.registerTool('create_risk', {
  title: 'Create risk',
  description: 'Add a risk. impact defaults to medium, status to open.',
  inputSchema: {
    slug: slugArg,
    risk: z.string().min(1).max(1000).describe('The risk statement.'),
    impact: PRIORITY.optional(),
    status: RISK_STATUS.optional(),
    mitigation: z.string().max(20000).optional(),
    if_match: ifMatchArg,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}, handler(async ({ slug, if_match, ...rest }) =>
  asText((await client.post(`/projects/${slug}/risks`, defined(rest), { ifMatch: if_match })).data)));

server.registerTool('update_risk', {
  title: 'Update risk',
  description: 'Partially update a risk — typically to change status or record a mitigation.',
  inputSchema: {
    slug: slugArg,
    risk_id: z.string().describe('e.g. R3'),
    risk: z.string().min(1).max(1000).optional(),
    impact: PRIORITY.optional(),
    status: RISK_STATUS.optional(),
    mitigation: z.string().max(20000).optional(),
    if_match: ifMatchArg,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, handler(async ({ slug, risk_id, if_match, ...rest }) =>
  asText((await client.patch(`/projects/${slug}/risks/${risk_id}`, defined(rest), { ifMatch: if_match })).data)));

server.registerTool('delete_risk', {
  title: 'Delete risk',
  description: 'Permanently delete a risk. Prefer setting status to "closed" to keep the record.',
  inputSchema: { slug: slugArg, risk_id: z.string(), if_match: ifMatchArg },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
}, handler(async ({ slug, risk_id, if_match }) => {
  await client.del(`/projects/${slug}/risks/${risk_id}`, { ifMatch: if_match });
  return asText({ deleted: risk_id });
}));

// ---------------------------------------------------------------------------
// Workstreams and milestones
// ---------------------------------------------------------------------------

for (const [kind, plural, idExample] of [
  ['workstream', 'workstreams', 'WS1'],
  ['milestone', 'milestones', 'M2'],
]) {
  const extraCreate = kind === 'workstream'
    ? { owner: z.string().max(200).optional(), purpose: z.string().max(5000).optional() }
    : {
        target: z.string().optional().describe('ISO date YYYY-MM-DD, or "" for none.'),
        exit: z.string().max(5000).optional().describe('Exit criteria.'),
      };

  server.registerTool(`list_${plural}`, {
    title: `List ${plural}`,
    description: `List a project's ${plural}. Task ids reference these by id.`,
    inputSchema: { slug: slugArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, handler(async ({ slug }) => asText((await client.get(`/projects/${slug}/${plural}`)).data)));

  server.registerTool(`create_${kind}`, {
    title: `Create ${kind}`,
    description: `Create a ${kind}. Do this before assigning a task to it — a task may only reference a ${kind} that already exists.`,
    inputSchema: {
      slug: slugArg,
      name: z.string().min(1).max(300),
      ...extraCreate,
      if_match: ifMatchArg,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, handler(async ({ slug, if_match, ...rest }) =>
    asText((await client.post(`/projects/${slug}/${plural}`, defined(rest), { ifMatch: if_match })).data)));

  server.registerTool(`update_${kind}`, {
    title: `Update ${kind}`,
    description: `Partially update a ${kind}.`,
    inputSchema: {
      slug: slugArg,
      [`${kind}_id`]: z.string().describe(`e.g. ${idExample}`),
      name: z.string().min(1).max(300).optional(),
      ...extraCreate,
      if_match: ifMatchArg,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, handler(async (args) => {
    const { slug, if_match, ...rest } = args;
    const id = rest[`${kind}_id`];
    delete rest[`${kind}_id`];
    return asText((await client.patch(`/projects/${slug}/${plural}/${id}`, defined(rest), { ifMatch: if_match })).data);
  }));

  server.registerTool(`delete_${kind}`, {
    title: `Delete ${kind}`,
    description: `Delete a ${kind}. Refused if any task still points at it, unless you pass force, which clears the reference from those tasks first. The tasks themselves are never deleted.`,
    inputSchema: {
      slug: slugArg,
      [`${kind}_id`]: z.string().describe(`e.g. ${idExample}`),
      force: z.boolean().optional().describe('Clear the reference from every task pointing at it, then delete.'),
      if_match: ifMatchArg,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, handler(async (args) => {
    const id = args[`${kind}_id`];
    const { data } = await client.del(
      `/projects/${args.slug}/${plural}/${id}` + (args.force ? '?force=true' : ''),
      { ifMatch: args.if_match });
    return asText(data || { deleted: id });
  }));
}

// ---------------------------------------------------------------------------
// Resources — each project's Markdown tracker, for clients that prefer
// attaching context over calling a tool.
// ---------------------------------------------------------------------------

server.registerResource(
  'project-tracker-markdown',
  new ResourceTemplate('tracker://{slug}/TRACKER.md', {
    list: async () => {
      try {
        const { data } = await client.get('/projects');
        return {
          resources: (data.projects || []).map((p) => ({
            uri: `tracker://${p.slug}/TRACKER.md`,
            name: `${p.name} — tracker`,
            description: `${p.done}/${p.total} tasks done, ${p.openRisks} open risks.`,
            mimeType: 'text/markdown',
          })),
        };
      } catch (err) {
        console.error('[mcp] could not list projects for resources:', err.message);
        return { resources: [] };
      }
    },
  }),
  {
    title: 'Project tracker (Markdown)',
    description: 'Human-readable Markdown rendering of a project: workstreams, milestones, tasks and risks.',
    mimeType: 'text/markdown',
  },
  async (uri, { slug }) => {
    const { data } = await client.get(`/projects/${slug}/export`, {
      query: { format: 'markdown' }, raw: true,
    });
    return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text: data }] };
  }
);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main() {
  // Probe once so a misconfigured URL or token is reported at startup, on
  // stderr, instead of surfacing as a confusing failure on the first tool call.
  try {
    const { data } = await client.get('/meta');
    console.error(`[mcp] tracker ${data.version} at ${client.origin} (auth ${data.authRequired ? 'required' : 'open'})`);
    if (data.authRequired && !TRACKER_TOKEN) {
      console.error('[mcp] WARNING: tracker requires a token but TRACKER_TOKEN is not set; calls will fail with 401.');
    }
  } catch (err) {
    console.error(`[mcp] WARNING: could not reach tracker at ${client.origin}: ${err.message}`);
    console.error('[mcp] starting anyway; tools will report the error until it is reachable.');
  }

  await server.connect(new StdioServerTransport());
  console.error('[mcp] project-tracker MCP server ready on stdio');
}

main().catch((err) => {
  console.error('[mcp] fatal:', err);
  process.exit(1);
});
