// MCP server integration tests.
//
// Drives the real server over a real stdio session using the SDK's client, against
// a real tracker process on a scratch data directory. Nothing is mocked, so a
// protocol-level regression (bad schema, stdout pollution, wrong content shape)
// shows up here.
//
//   npm test    (from mcp/)

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_ENTRY = path.join(HERE, '..', 'index.js');
const TRACKER_ENTRY = path.join(HERE, '..', '..', 'server.js');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const SEED = {
  meta: { title: 'MCP Seed', subtitle: '', environment: 'test' },
  workstreams: [{ id: 'WS1', name: 'Platform', owner: 'Austen', purpose: 'base' }],
  milestones: [{ id: 'M1', name: 'Alpha', target: '2026-08-01', exit: 'demo' }],
  tasks: [
    { id: 'T1', title: 'Existing task', workstream: 'WS1', milestone: 'M1', owner: 'Austen', due: '', priority: 'high', status: 'todo', notes: '', tags: ['seed'], subtasks: [] },
  ],
  risks: [{ id: 'R1', risk: 'A seeded risk', impact: 'high', status: 'open', mitigation: '' }],
  // Tags are a closed vocabulary, so the fixture declares the ones its tests use.
  tags: [{ name: 'seed' }, { name: 'mcp' }, { name: 'test' }],
};

async function startTracker(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tracker-'));
  fs.mkdirSync(path.join(dir, 'data', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'registry.json'), JSON.stringify(
    [{ slug: 'mcp-seed', name: 'MCP Seed', color: '#7511e2', createdAt: new Date().toISOString(), archived: false }]));
  fs.writeFileSync(path.join(dir, 'data', 'projects', 'mcp-seed.json'), JSON.stringify(SEED, null, 2));

  const port = await freePort();
  const child = spawn(process.execPath, [TRACKER_ENTRY], {
    env: {
      ...process.env,
      PORT: String(port), HOST: '127.0.0.1',
      DATA_DIR: path.join(dir, 'data'),
      EXPORTS_DIR: path.join(dir, 'exports'),
      LOG_REQUESTS: '0',
      ...env,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10000;
  for (;;) {
    try { if ((await fetch(`${url}/healthz`)).ok) break; } catch (_) { /* waiting */ }
    if (Date.now() > deadline) throw new Error('tracker did not start');
    await new Promise((r) => setTimeout(r, 50));
  }
  return { url, dir, stop() { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } };
}

async function connectMcp(env) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_ENTRY],
    env: { ...process.env, ...env },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test-harness', version: '1.0.0' });
  await client.connect(transport);
  return { client, async stop() { await client.close(); } };
}

/** Tool result text, asserting success. */
function textOf(res) {
  assert.ok(!res.isError, `tool returned an error: ${res.content?.[0]?.text}`);
  assert.equal(res.content[0].type, 'text');
  return res.content[0].text;
}
const jsonOf = (res) => JSON.parse(textOf(res));
/** Tool result text, asserting failure. */
function errorTextOf(res) {
  assert.equal(res.isError, true, `expected an error, got: ${res.content?.[0]?.text}`);
  return res.content[0].text;
}

// ---------------------------------------------------------------------------

describe('mcp server against a live tracker', () => {
  let tracker, mcp, client;

  before(async () => {
    tracker = await startTracker();
    mcp = await connectMcp({ TRACKER_URL: tracker.url });
    client = mcp.client;
  });
  after(async () => {
    if (mcp) await mcp.stop();
    if (tracker) tracker.stop();
  });

  test('handshake reports server identity and instructions', async () => {
    const v = client.getServerVersion();
    assert.equal(v.name, 'project-tracker');
    const instructions = client.getInstructions();
    assert.match(instructions, /list_projects/);
  });

  test('tools/list advertises the full documented surface', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    const expected = [
      'complete_group',
      'get_settings',
      'create_milestone', 'create_person', 'create_project', 'create_risk', 'create_tag', 'create_task', 'create_workstream',
      'delete_milestone', 'delete_person', 'delete_project', 'delete_risk', 'delete_tag', 'delete_task', 'delete_workstream',
      'export_project', 'get_overview', 'get_project', 'get_project_state', 'get_task',
      'list_milestones', 'list_people', 'list_projects', 'list_risks', 'list_tags', 'list_tasks', 'list_workstreams',
      'move_task',
      'update_milestone', 'update_project', 'update_risk', 'update_settings', 'update_tag', 'update_task', 'update_workstream',
    ].sort();
    assert.deepEqual(names, expected);

    // Every tool must be self-describing and carry a JSON Schema.
    for (const t of tools) {
      assert.ok(t.description && t.description.length > 20, `${t.name} needs a real description`);
      assert.equal(t.inputSchema.type, 'object', `${t.name} needs an object input schema`);
    }
  });

  test('read tools are annotated read-only and deletes are marked destructive', async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.equal(byName.list_tasks.annotations.readOnlyHint, true);
    assert.equal(byName.get_project_state.annotations.readOnlyHint, true);
    assert.equal(byName.delete_task.annotations.destructiveHint, true);
    assert.equal(byName.delete_project.annotations.destructiveHint, true);
    assert.equal(byName.create_task.annotations.readOnlyHint, false);
  });

  test('get_overview rolls up every project in one call', async () => {
    const out = jsonOf(await client.callTool({ name: 'get_overview', arguments: { horizon_days: 30 } }));
    assert.equal(out.horizonDays, 30);
    assert.ok(out.totals.tasks >= 1);
    assert.ok(Array.isArray(out.projects));
    for (const k of ['overdue', 'dueSoon', 'blocked', 'risks']) {
      assert.equal(typeof out.attention[k].total, 'number');
      assert.ok(Array.isArray(out.attention[k].items));
    }
    // The seeded project has one blocked-free todo and one open risk.
    assert.ok(out.attention.risks.items.some((r) => r.id === 'R1'));
  });

  test('list_projects returns the seeded project with stats', async () => {
    const out = jsonOf(await client.callTool({ name: 'list_projects', arguments: {} }));
    assert.equal(out.projects.length, 1);
    assert.equal(out.projects[0].slug, 'mcp-seed');
    assert.equal(out.projects[0].total, 1);
  });

  test('get_project_state includes an etag for optimistic concurrency', async () => {
    const out = jsonOf(await client.callTool({ name: 'get_project_state', arguments: { slug: 'mcp-seed' } }));
    assert.match(out.etag, /^"[0-9a-f]{32}"$/);
    assert.equal(out.tasks.length, 1);
    assert.equal(out.workstreams[0].id, 'WS1');
  });

  test('create_task then get_task round-trips, mapping snake_case arguments', async () => {
    const created = jsonOf(await client.callTool({
      name: 'create_task',
      arguments: {
        slug: 'mcp-seed', title: 'From MCP', workstream: 'WS1', priority: 'high',
        notes: 'created by a tool call', tags: ['mcp', 'test'],
        subtasks: [{ text: 'first step' }, { text: 'second step', done: true }],
      },
    }));
    assert.match(created.id, /^T\d+$/);
    assert.equal(created.priority, 'high');
    assert.deepEqual(created.tags, ['mcp', 'test']);
    assert.equal(created.subtasks.length, 2);
    assert.equal(created.subtasks[1].done, true);

    const got = jsonOf(await client.callTool({
      name: 'get_task', arguments: { slug: 'mcp-seed', task_id: created.id },
    }));
    assert.equal(got.title, 'From MCP');
  });

  test('update_task is partial and cancelled_reason maps to cancelledReason', async () => {
    const created = jsonOf(await client.callTool({
      name: 'create_task', arguments: { slug: 'mcp-seed', title: 'To cancel' },
    }));
    const cancelled = jsonOf(await client.callTool({
      name: 'update_task',
      arguments: { slug: 'mcp-seed', task_id: created.id, status: 'cancelled', cancelled_reason: 'no longer needed' },
    }));
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.cancelledReason, 'no longer needed');
    assert.equal(cancelled.title, 'To cancel', 'untouched fields survive a partial update');
  });

  test('list_tasks honours filters', async () => {
    const out = jsonOf(await client.callTool({
      name: 'list_tasks', arguments: { slug: 'mcp-seed', status: 'todo', priority: 'high' },
    }));
    assert.ok(out.tasks.every((t) => t.status === 'todo' && t.priority === 'high'));
    assert.equal(typeof out.total, 'number');

    const search = jsonOf(await client.callTool({
      name: 'list_tasks', arguments: { slug: 'mcp-seed', q: 'from mcp' },
    }));
    assert.ok(search.tasks.some((t) => t.title === 'From MCP'));
  });

  // The whole point of returning isError with the field list: the model can fix
  // its own arguments rather than guessing.
  test('a server-side validation failure comes back with the offending fields', async () => {
    const res = await client.callTool({
      name: 'update_task',
      arguments: { slug: 'mcp-seed', task_id: 'T1', milestone: 'M999' },
    });
    const text = errorTextOf(res);
    assert.match(text, /validation_failed/);
    assert.match(text, /Invalid fields:/);
    assert.match(text, /milestone.*no such milestone/s);
  });

  test('cancelling without a reason is reported as a field error', async () => {
    const res = await client.callTool({
      name: 'update_task', arguments: { slug: 'mcp-seed', task_id: 'T1', status: 'cancelled' },
    });
    assert.match(errorTextOf(res), /cancelledReason.*required/s);
  });

  test('a client-side schema violation is rejected before any HTTP call', async () => {
    const res = await client.callTool({
      name: 'update_task', arguments: { slug: 'mcp-seed', task_id: 'T1', status: 'not-a-status' },
    });
    assert.equal(res.isError, true);
  });

  test('unknown ids surface as not_found', async () => {
    const res = await client.callTool({
      name: 'get_task', arguments: { slug: 'mcp-seed', task_id: 'T99999' },
    });
    assert.match(errorTextOf(res), /not_found/);
  });

  test('still_referenced errors include the remediation hint', async () => {
    const res = await client.callTool({
      name: 'delete_workstream', arguments: { slug: 'mcp-seed', workstream_id: 'WS1' },
    });
    const text = errorTextOf(res);
    assert.match(text, /still_referenced/);
    assert.match(text, /reassign the referencing tasks first/);
  });

  test('if_match surfaces precondition_failed with a retry hint', async () => {
    const { etag } = jsonOf(await client.callTool({
      name: 'get_project_state', arguments: { slug: 'mcp-seed' },
    }));
    // Change the project so the etag goes stale.
    await client.callTool({ name: 'create_task', arguments: { slug: 'mcp-seed', title: 'bump version' } });
    const res = await client.callTool({
      name: 'update_task', arguments: { slug: 'mcp-seed', task_id: 'T1', owner: 'stale', if_match: etag },
    });
    const text = errorTextOf(res);
    assert.match(text, /precondition_failed/);
    assert.match(text, /Re-read the project and retry/);
  });

  test('workstream and milestone lifecycle', async () => {
    const ws = jsonOf(await client.callTool({
      name: 'create_workstream', arguments: { slug: 'mcp-seed', name: 'Docs', owner: 'me', purpose: 'writing' },
    }));
    assert.match(ws.id, /^WS\d+$/);

    const updated = jsonOf(await client.callTool({
      name: 'update_workstream', arguments: { slug: 'mcp-seed', workstream_id: ws.id, owner: 'you' },
    }));
    assert.equal(updated.owner, 'you');
    assert.equal(updated.name, 'Docs');

    const listed = jsonOf(await client.callTool({ name: 'list_workstreams', arguments: { slug: 'mcp-seed' } }));
    assert.ok(listed.workstreams.some((w) => w.id === ws.id));

    const del = jsonOf(await client.callTool({
      name: 'delete_workstream', arguments: { slug: 'mcp-seed', workstream_id: ws.id },
    }));
    assert.equal(del.deleted, ws.id);

    const ms = jsonOf(await client.callTool({
      name: 'create_milestone', arguments: { slug: 'mcp-seed', name: 'Beta', target: '2026-09-01', exit: 'ships' },
    }));
    assert.equal(ms.target, '2026-09-01');
    assert.equal(jsonOf(await client.callTool({
      name: 'update_milestone', arguments: { slug: 'mcp-seed', milestone_id: ms.id, name: 'Beta 2' },
    })).name, 'Beta 2');
    assert.equal(jsonOf(await client.callTool({
      name: 'delete_milestone', arguments: { slug: 'mcp-seed', milestone_id: ms.id },
    })).deleted, ms.id);
  });

  test('risk lifecycle', async () => {
    const r = jsonOf(await client.callTool({
      name: 'create_risk', arguments: { slug: 'mcp-seed', risk: 'MCP-created risk', impact: 'low' },
    }));
    assert.equal(r.impact, 'low');
    assert.equal(r.status, 'open');
    assert.equal(jsonOf(await client.callTool({
      name: 'update_risk', arguments: { slug: 'mcp-seed', risk_id: r.id, status: 'mitigating', mitigation: 'handled' },
    })).status, 'mitigating');
    assert.equal(jsonOf(await client.callTool({
      name: 'delete_risk', arguments: { slug: 'mcp-seed', risk_id: r.id },
    })).deleted, r.id);
  });

  test('project lifecycle including clone', async () => {
    const p = jsonOf(await client.callTool({
      name: 'create_project', arguments: { name: 'From MCP Project', color: '#123abc', clone_from: 'mcp-seed' },
    }));
    assert.equal(p.slug, 'from-mcp-project');
    assert.equal(p.color, '#123abc');

    const state = jsonOf(await client.callTool({ name: 'get_project_state', arguments: { slug: p.slug } }));
    assert.ok(state.workstreams.length >= 1, 'clone copied structure');
    assert.equal(state.tasks.length, 0, 'clone did not copy tasks');

    assert.equal(jsonOf(await client.callTool({
      name: 'update_project', arguments: { slug: p.slug, archived: true },
    })).archived, true);

    assert.equal(jsonOf(await client.callTool({
      name: 'delete_project', arguments: { slug: p.slug },
    })).deleted, p.slug);
  });

  test('move_task reports what could not be carried across', async () => {
    const proj = jsonOf(await client.callTool({ name: 'create_project', arguments: { name: 'Elsewhere' } }));
    // A dedicated tag: reusing 'seed' would perturb the usage count another
    // test asserts on.
    jsonOf(await client.callTool({
      name: 'create_tag', arguments: { name: 'movable', scope: 'project', slug: 'mcp-seed' },
    }));
    const task = jsonOf(await client.callTool({
      name: 'create_task', arguments: { slug: 'mcp-seed', title: 'to move', workstream: 'WS1', tags: ['movable'] },
    }));
    const r = jsonOf(await client.callTool({
      name: 'move_task', arguments: { slug: 'mcp-seed', task_id: task.id, target: proj.slug, mode: 'copy' },
    }));
    assert.equal(r.mode, 'copy');
    assert.equal(r.to, proj.slug);
    // Elsewhere has no Platform workstream and no 'seed' tag, so both are lost
    // -- and the report has to say so rather than leave it to be discovered.
    assert.equal(r.report.clearedWorkstream, 'Platform');
    assert.deepEqual(r.report.droppedTags, ['movable']);
    assert.deepEqual(r.task.tags, []);
  });

  test('complete_group closes a workstream and its open tasks', async () => {
    const t = jsonOf(await client.callTool({
      name: 'create_task', arguments: { slug: 'mcp-seed', title: 'to close', workstream: 'WS1' } }));
    const r = jsonOf(await client.callTool({
      name: 'complete_group',
      arguments: { slug: 'mcp-seed', kind: 'workstreams', id: 'WS1', close_tasks: true } }));
    assert.equal(r.status, 'complete');
    assert.ok(r.closed.includes(t.id));
    assert.deepEqual(r.stillOpen, []);
    assert.equal(jsonOf(await client.callTool({
      name: 'get_task', arguments: { slug: 'mcp-seed', task_id: t.id } })).status, 'done');
  });

  test('update_settings sets a banner and get_settings reads it back', async () => {
    const r = jsonOf(await client.callTool({
      name: 'update_settings',
      arguments: { classification_enabled: true, classification_level: 'cui', classification_caveat: 'nofora' } }));
    assert.equal(r.resolved.classification.banner, 'CUI//NOFORA');
    const g = jsonOf(await client.callTool({ name: 'get_settings', arguments: {} }));
    assert.equal(g.settings.classification.level, 'cui');
    assert.equal(g.settings.classification.enabled, true);
  });

  test('list_tags without a slug returns the global vocabulary', async () => {
    const out = jsonOf(await client.callTool({ name: 'list_tags', arguments: {} }));
    assert.ok(Array.isArray(out.tags));
    assert.ok(out.tags.every((t) => t.scope === 'global'), 'global endpoint returns only global tags');
  });

  test('update_tag renames a tag and retags the tasks carrying it', async () => {
    jsonOf(await client.callTool({ name: 'create_tag', arguments: { name: 'typoo', scope: 'project', slug: 'mcp-seed' } }));
    const t = jsonOf(await client.callTool({
      name: 'create_task', arguments: { slug: 'mcp-seed', title: 'carries typo', tags: ['typoo'] } }));
    jsonOf(await client.callTool({
      name: 'update_tag', arguments: { name: 'typoo', scope: 'project', slug: 'mcp-seed', new_name: 'typo-fixed' } }));
    // A tag in use cannot be deleted, so rename is the only route -- and it has
    // to carry the tasks with it.
    const after = jsonOf(await client.callTool({ name: 'get_task', arguments: { slug: 'mcp-seed', task_id: t.id } }));
    assert.deepEqual(after.tags, ['typo-fixed']);
  });

  test('update_tag promotes a project tag to global', async () => {
    jsonOf(await client.callTool({ name: 'create_tag', arguments: { name: 'risingstar', scope: 'project', slug: 'mcp-seed' } }));
    const r = jsonOf(await client.callTool({
      name: 'update_tag', arguments: { name: 'risingstar', scope: 'project', slug: 'mcp-seed', new_scope: 'global' } }));
    assert.equal(r.scope, 'global');
    const globals = jsonOf(await client.callTool({ name: 'list_tags', arguments: {} }));
    assert.ok(globals.tags.some((x) => x.name === 'risingstar'));
  });

  test('export_project returns Markdown text, not JSON', async () => {
    const md = textOf(await client.callTool({ name: 'export_project', arguments: { slug: 'mcp-seed' } }));
    assert.match(md, /^# MCP Seed — Tracker/);
    assert.match(md, /## Tasks/);

    const csv = textOf(await client.callTool({
      name: 'export_project', arguments: { slug: 'mcp-seed', format: 'tasks.csv' },
    }));
    assert.match(csv.split('\n')[0], /^id,title,workstream/);
  });

  test('assignees come from a roster, and an unknown one is refused', async () => {
    const bad = await client.callTool({
      name: 'create_task', arguments: { slug: 'mcp-seed', title: 'bad owner', owner: 'Ghost' } });
    assert.match(errorTextOf(bad), /unknown assignee/);

    jsonOf(await client.callTool({ name: 'create_person', arguments: { name: 'Ghost' } }));
    const ok = jsonOf(await client.callTool({
      name: 'create_task', arguments: { slug: 'mcp-seed', title: 'good owner', owner: 'Ghost' } }));
    assert.equal(ok.owner, 'Ghost');
    assert.ok((jsonOf(await client.callTool({ name: 'list_people', arguments: {} }))).people
      .some((p) => p.name === 'Ghost'));
  });

  test('list_tags returns the vocabulary with scope and usage', async () => {
    const out = jsonOf(await client.callTool({ name: 'list_tags', arguments: { slug: 'mcp-seed' } }));
    const seed = out.tags.find((t) => t.name === 'seed');
    assert.ok(seed, `expected the seeded tag, got ${out.tags.map((t) => t.name)}`);
    assert.equal(seed.scope, 'project');
    assert.equal(seed.uses, 1);
  });

  test('create_tag then use it; an unregistered tag is refused', async () => {
    const bad = await client.callTool({
      name: 'create_task', arguments: { slug: 'mcp-seed', title: 'bad tag', tags: ['nonexistent'] },
    });
    assert.match(errorTextOf(bad), /unknown tag/);

    jsonOf(await client.callTool({
      name: 'create_tag', arguments: { name: 'from-mcp', scope: 'project', slug: 'mcp-seed' },
    }));
    const ok = jsonOf(await client.callTool({
      name: 'create_task', arguments: { slug: 'mcp-seed', title: 'good tag', tags: ['from-mcp'] },
    }));
    assert.deepEqual(ok.tags, ['from-mcp']);
  });

  test('create_tag with project scope and no slug fails clearly', async () => {
    const r = await client.callTool({ name: 'create_tag', arguments: { name: 'x', scope: 'project' } });
    assert.match(errorTextOf(r), /slug is required/);
  });

  test('delete_tag refuses while a task still carries it, unless forced', async () => {
    const r = await client.callTool({
      name: 'delete_tag', arguments: { name: 'from-mcp', scope: 'project', slug: 'mcp-seed' },
    });
    assert.match(errorTextOf(r), /still_referenced/);

    // force is the deliberate version: untag, then delete.
    const forced = jsonOf(await client.callTool({
      name: 'delete_tag', arguments: { name: 'from-mcp', scope: 'project', slug: 'mcp-seed', force: true },
    }));
    assert.equal(forced.untagged, 1);
    const tags = jsonOf(await client.callTool({ name: 'list_tags', arguments: { slug: 'mcp-seed' } }));
    assert.ok(!tags.tags.some((t) => t.name === 'from-mcp'));
  });

  test('resources list one entry per project and read as Markdown', async () => {
    const { resources } = await client.listResources();
    assert.ok(resources.length >= 1);
    const seed = resources.find((r) => r.uri === 'tracker://mcp-seed/TRACKER.md');
    assert.ok(seed, `expected a resource for mcp-seed, got ${resources.map((r) => r.uri)}`);
    assert.equal(seed.mimeType, 'text/markdown');

    const read = await client.readResource({ uri: seed.uri });
    assert.equal(read.contents[0].mimeType, 'text/markdown');
    assert.match(read.contents[0].text, /^# MCP Seed — Tracker/);
  });
});

describe('mcp server with a tracker that requires auth', () => {
  let tracker, withToken, withoutToken;

  before(async () => {
    tracker = await startTracker({ API_TOKEN: 'mcp-test-token' });
    withToken = await connectMcp({ TRACKER_URL: tracker.url, TRACKER_TOKEN: 'mcp-test-token' });
    withoutToken = await connectMcp({ TRACKER_URL: tracker.url });
  });
  after(async () => {
    if (withToken) await withToken.stop();
    if (withoutToken) await withoutToken.stop();
    if (tracker) tracker.stop();
  });

  test('the token is forwarded as a bearer credential', async () => {
    const out = jsonOf(await withToken.client.callTool({ name: 'list_projects', arguments: {} }));
    assert.equal(out.projects[0].slug, 'mcp-seed');
  });

  test('a missing token yields an actionable error naming TRACKER_TOKEN', async () => {
    const res = await withoutToken.client.callTool({ name: 'list_projects', arguments: {} });
    const text = errorTextOf(res);
    assert.match(text, /unauthorized/);
    assert.match(text, /TRACKER_TOKEN/);
  });
});

describe('mcp server with an unreachable tracker', () => {
  let mcp;
  before(async () => {
    // Port 1 is reserved and nothing listens there.
    mcp = await connectMcp({ TRACKER_URL: 'http://127.0.0.1:1', TRACKER_TIMEOUT_MS: '2000' });
  });
  after(async () => { if (mcp) await mcp.stop(); });

  // Starting anyway (rather than exiting) matters: an MCP client usually launches
  // this at its own startup, when the tracker may not be up yet.
  test('the session still starts and tools report an actionable error', async () => {
    const { tools } = await mcp.client.listTools();
    assert.ok(tools.length > 20, 'tools are still advertised');

    const res = await mcp.client.callTool({ name: 'list_projects', arguments: {} });
    const text = errorTextOf(res);
    assert.match(text, /network_error/);
    assert.match(text, /Could not reach the tracker/);
    assert.match(text, /TRACKER_URL/);
  });
});
