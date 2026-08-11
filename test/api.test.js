'use strict';

// API v1 test suite. Zero dependencies: node:test + global fetch only.
//
//   npm test          (node --test test/)
//
// Each test file spawns real server processes against scratch data directories
// under os.tmpdir(), so nothing here touches the working tree's data/ or
// exports/. Several tests are named for the specific pre-v1 defect they pin.

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER = path.join(__dirname, '..', 'server.js');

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

const SEED_PROJECT = {
  meta: { title: 'Seed Project', subtitle: '', environment: 'test' },
  workstreams: [
    { id: 'WS1', name: 'Platform', owner: 'Austen', purpose: 'base' },
    { id: 'WS2', name: 'Docs', owner: '', purpose: '' },
  ],
  milestones: [{ id: 'M1', name: 'Alpha', target: '2026-08-01', exit: 'demo works' }],
  tasks: [
    { id: 'T1', title: 'First', workstream: 'WS1', milestone: 'M1', owner: 'Austen', due: '2026-08-01', priority: 'high', status: 'todo', notes: 'n', tags: ['alpha'], subtasks: [] },
    { id: 'T2', title: 'Second', workstream: 'WS2', milestone: '', owner: 'Other', due: '', priority: 'low', status: 'done', notes: '', tags: ['beta', 'alpha'], subtasks: [] },
  ],
  risks: [{ id: 'R1', risk: 'Only risk', impact: 'high', status: 'open', mitigation: 'none' }],
};

// Spawn a server on its own port + scratch dirs. Returns a small client bound to it.
async function startServer(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-test-'));
  fs.mkdirSync(path.join(dir, 'data', 'projects'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'data', 'registry.json'),
    JSON.stringify([{ slug: 'seed', name: 'Seed Project', color: '#7511e2', createdAt: new Date().toISOString(), archived: false }], null, 2)
  );
  fs.writeFileSync(path.join(dir, 'data', 'projects', 'seed.json'), JSON.stringify(SEED_PROJECT, null, 2));
  // Assignees are a closed roster, so the fixture declares the names its tests
  // use. Without this every test that sets an owner would 422.
  fs.writeFileSync(path.join(dir, 'data', 'people.json'), JSON.stringify({
    people: ['Austen', 'Other', 'x', 'winner', 'loser', 'star', 'owner-a', 'owner-b',
             'someone else', 'stale', 'dialog test'].map((name) => ({ name })),
  }, null, 2));

  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: path.join(dir, 'data'),
      EXPORTS_DIR: path.join(dir, 'exports'),
      LOG_REQUESTS: '0',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${stderr}`);
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) break;
    } catch (_) { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server did not start: ${stderr}`);
    await new Promise((r) => setTimeout(r, 50));
  }

  const token = env.API_TOKEN;
  async function req(method, p, body, headers = {}) {
    const h = { ...headers };
    if (token && !('Authorization' in h)) h.Authorization = `Bearer ${token}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(base + p, {
      method,
      headers: h,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : undefined; } catch (_) { json = undefined; }
    return { status: res.status, headers: res.headers, body: json, text };
  }

  return {
    base, dir, child, req,
    api: (m, p, b, h) => req(m, '/api/v1' + p, b, h),
    stop() {
      child.kill('SIGKILL');
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    },
  };
}

// ---------------------------------------------------------------------------

describe('service basics', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('GET /healthz does not touch project data', async () => {
    // Corrupt the project file: liveness must still report ok, because a probe
    // failing on bad data would make the container look dead.
    const f = path.join(s.dir, 'data', 'projects', 'seed.json');
    const good = fs.readFileSync(f);
    fs.writeFileSync(f, '{ this is not json');
    const r = await s.req('GET', '/healthz');
    fs.writeFileSync(f, good);
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'ok');
  });

  test('GET /api/v1/meta advertises enums and auth mode', async () => {
    const r = await s.api('GET', '/meta');
    assert.equal(r.status, 200);
    assert.equal(r.body.apiVersion, 'v1');
    assert.equal(r.body.authRequired, false);
    assert.deepEqual(r.body.taskStatuses, ['todo', 'in_progress', 'blocked', 'done', 'cancelled']);
    assert.deepEqual(r.body.riskStatuses, ['open', 'mitigating', 'closed']);
  });

  test('GET /openapi.yaml is served', async () => {
    const r = await s.req('GET', '/openapi.yaml');
    assert.equal(r.status, 200);
    assert.match(r.text, /^openapi: 3\.1\.0/);
  });

  test('the unversioned /api/* surface reports its replacement', async () => {
    const r = await s.req('GET', '/api/projects');
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'unversioned_api_removed');
    assert.match(r.body.error.message, /\/api\/v1/);
  });

  test('unknown v1 endpoint is a structured 404', async () => {
    const r = await s.api('GET', '/nope');
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'not_found');
  });

  test('wrong method returns 405 with an Allow header', async () => {
    const r = await s.api('PUT', '/projects/seed/tasks/T1', { title: 'x' });
    assert.equal(r.status, 405);
    assert.equal(r.body.error.code, 'method_not_allowed');
    assert.equal(r.headers.get('allow'), 'GET, PATCH, DELETE');
  });

  test('static file serving refuses traversal', async () => {
    const r = await s.req('GET', '/../server.js');
    assert.notEqual(r.status, 200);
    assert.doesNotMatch(r.text, /use strict/);
  });
});

describe('request body handling', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('invalid JSON is 400, not 500', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', '{"title": ');
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'invalid_json');
  });

  test('a JSON array body is rejected', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', '[1,2,3]');
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'invalid_body');
  });

  test('oversized body is 413', async () => {
    const big = { title: 'x'.repeat(200), notes: 'y'.repeat(2 * 1024 * 1024) };
    const r = await s.api('POST', '/projects/seed/tasks', big);
    assert.equal(r.status, 413);
    assert.equal(r.body.error.code, 'payload_too_large');
  });

  // Pre-v1 accumulated the body with `data += chunk`, decoding each chunk
  // independently. A multi-byte character split across a chunk boundary was
  // corrupted into replacement characters.
  // Pre-v1 accumulated the body with `data += chunk`, which decodes each chunk
  // independently, so a multi-byte character straddling a chunk boundary became
  // U+FFFD. It only bites above one socket read (~64 KB) -- below that the whole
  // body arrives as a single chunk and nothing is split. Measured on the pre-v1
  // server: 3 corrupted characters at a 90 KB body, 22 at 900 KB. So this body
  // is deliberately built well past that threshold.
  test('multi-byte UTF-8 survives a body split across chunks', async () => {
    const notes = '日本語テキスト'.repeat(2800);           // 19600 chars, 58.8 KB
    // 400 chars keeps each title under the 500-char subtask cap; 200 of them
    // still push the body well past one socket read.
    const chunkText = '日本語テキストの詳細'.repeat(40);     // 400 chars, 1.2 KB each
    const subtasks = Array.from({ length: 200 }, () => ({ text: chunkText }));
    const payload = { title: 'unicode ✅ é 日本 🚀', notes, subtasks };
    const wireBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    assert.ok(wireBytes > 200 * 1024, `body should span many chunks, got ${wireBytes} bytes`);

    const create = await s.api('POST', '/projects/seed/tasks', payload);
    assert.equal(create.status, 201);

    const got = (await s.api('GET', `/projects/seed/tasks/${create.body.id}`)).body;
    assert.equal(got.title, 'unicode ✅ é 日本 🚀');
    assert.equal(got.notes, notes, 'notes round-trip byte-exact');
    assert.equal(got.subtasks.length, 200);
    for (const st of got.subtasks) assert.equal(st.text, chunkText);

    // Belt and braces: no replacement character anywhere in the stored record.
    assert.ok(!JSON.stringify(got).includes('�'), 'no U+FFFD anywhere in the task');
  });

  test('subtask text and count are bounded', async () => {
    const tooLong = await s.api('POST', '/projects/seed/tasks',
      { title: 'long subtask', subtasks: [{ text: 'x'.repeat(501) }] });
    assert.equal(tooLong.status, 422);
    assert.equal(tooLong.body.error.details[0].field, 'subtasks[0].text');
    assert.match(tooLong.body.error.details[0].message, /notes/, 'says where long detail should go');

    const tooMany = await s.api('POST', '/projects/seed/tasks',
      { title: 'many subtasks', subtasks: Array.from({ length: 501 }, () => ({ text: 'x' })) });
    assert.equal(tooMany.status, 422);
    assert.equal(tooMany.body.error.details[0].field, 'subtasks');
  });

  // A subtask is a one-line title plus optional detail. Long text used to wrap
  // the row into a paragraph and pull the checkbox out of line with it.
  test('a subtask title is forced onto one line without losing characters', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', {
      title: 'multiline subtask',
      subtasks: [{ text: '  first line\nsecond   line\t\tthird  ' }],
    });
    assert.equal(r.status, 201);
    // Collapsed, not rejected and not truncated: pasting a wrapped line should
    // give a tidy title rather than a validation error.
    assert.equal(r.body.subtasks[0].text, 'first line second line third');
  });

  test('subtask notes round-trip and are omitted when empty', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', {
      title: 'subtask with detail',
      subtasks: [
        { text: 'has detail', notes: 'the long explanation goes here' },
        { text: 'no detail' },
        { text: 'blank detail', notes: '   ' },
      ],
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.subtasks[0].notes, 'the long explanation goes here');
    // Absent rather than empty-string, so subtasks without detail are byte-for
    // -byte what they were before this field existed.
    assert.equal('notes' in r.body.subtasks[1], false);
    assert.equal('notes' in r.body.subtasks[2], false);
  });

  test('subtask notes are bounded and type-checked', async () => {
    const long = await s.api('POST', '/projects/seed/tasks',
      { title: 'long notes', subtasks: [{ text: 'ok', notes: 'x'.repeat(2001) }] });
    assert.equal(long.status, 422);
    assert.equal(long.body.error.details[0].field, 'subtasks[0].notes');

    const wrong = await s.api('POST', '/projects/seed/tasks',
      { title: 'bad notes', subtasks: [{ text: 'ok', notes: 42 }] });
    assert.equal(wrong.status, 422);
    assert.equal(wrong.body.error.details[0].field, 'subtasks[0].notes');
  });

  // The title cap was chosen to sit above the longest subtask already stored.
  // Had it been set lower, editing anything about those tasks would fail.
  test('an existing long subtask stays editable', async () => {
    const long = 'y'.repeat(400);   // longer than a line, shorter than the cap
    const created = await s.api('POST', '/projects/seed/tasks',
      { title: 'legacy long subtask', subtasks: [{ text: long }] });
    assert.equal(created.status, 201);

    // An unrelated edit resubmits the whole subtask array; it must not be
    // rejected because of a subtask the user never touched.
    const patched = await s.api('PATCH', `/projects/seed/tasks/${created.body.id}`, {
      owner: 'someone else',
      subtasks: created.body.subtasks,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.subtasks[0].text, long);
  });
});

describe('projects', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('list returns an envelope with rollup stats', async () => {
    const r = await s.api('GET', '/projects');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.projects));
    const seed = r.body.projects.find((p) => p.slug === 'seed');
    assert.equal(seed.total, 2);
    assert.equal(seed.done, 1);
    assert.equal(seed.openRisks, 1);
  });

  // The UI filters archived projects client-side and offers "Unarchive", so a
  // list that hid them by default would make an archived project unreachable.
  test('archived projects are listed by default and filterable on request', async () => {
    await s.api('POST', '/projects', { name: 'Archived One' });
    await s.api('PATCH', '/projects/archived-one', { archived: true });

    const all = await s.api('GET', '/projects');
    assert.ok(all.body.projects.some((p) => p.slug === 'archived-one'), 'archived shown by default');

    const active = await s.api('GET', '/projects?archived=false');
    assert.ok(!active.body.projects.some((p) => p.slug === 'archived-one'));

    const arch = await s.api('GET', '/projects?archived=true');
    assert.deepEqual(arch.body.projects.map((p) => p.slug), ['archived-one']);
  });

  test('create derives a slug and de-duplicates it', async () => {
    const a = await s.api('POST', '/projects', { name: 'Same Name' });
    const b = await s.api('POST', '/projects', { name: 'Same Name' });
    assert.equal(a.status, 201);
    assert.equal(a.body.slug, 'same-name');
    assert.equal(b.body.slug, 'same-name-2');
    assert.equal(a.headers.get('location'), '/api/v1/projects/same-name');
  });

  test('create rejects a bad colour', async () => {
    const r = await s.api('POST', '/projects', { name: 'Bad Colour', color: 'octarine' });
    assert.equal(r.status, 422);
    assert.deepEqual(r.body.error.details, [{ field: 'color', message: 'must be a hex colour like #7511e2' }]);
  });

  test('rename keeps the project document title in step', async () => {
    await s.api('POST', '/projects', { name: 'Renamable' });
    await s.api('PATCH', '/projects/renamable', { name: 'Renamed' });
    const st = await s.api('GET', '/projects/renamable/state');
    assert.equal(st.body.meta.title, 'Renamed');
  });

  test('cloneFrom copies structure but not tasks or risks', async () => {
    const r = await s.api('POST', '/projects', { name: 'Cloned', cloneFrom: 'seed' });
    assert.equal(r.status, 201);
    const st = await s.api('GET', `/projects/${r.body.slug}/state`);
    assert.equal(st.body.workstreams.length, 2);
    assert.equal(st.body.milestones.length, 1);
    assert.equal(st.body.tasks.length, 0);
    assert.equal(st.body.risks.length, 0);
  });

  // Pre-v1 joined cloneFrom straight onto a filesystem path with no format or
  // existence check, so a caller could read any .json file on the host.
  test('cloneFrom cannot escape the projects directory', async () => {
    for (const evil of ['../../etc/passwd', '../registry', '/etc/passwd', 'a/../../b']) {
      const r = await s.api('POST', '/projects', { name: 'Evil ' + evil, cloneFrom: evil });
      assert.equal(r.status, 422, `expected rejection for ${evil}`);
      assert.equal(r.body.error.details[0].field, 'cloneFrom');
    }
  });

  test('cloneFrom must name a project that exists', async () => {
    const r = await s.api('POST', '/projects', { name: 'Ghost Clone', cloneFrom: 'does-not-exist' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'clone_source_missing');
  });

  test('a malformed slug in the path is rejected', async () => {
    const r = await s.api('GET', '/projects/NOT_A_SLUG');
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'invalid_slug');
  });

  test('delete removes the project, its data file and its exports', async () => {
    const c = await s.api('POST', '/projects', { name: 'Doomed' });
    const slug = c.body.slug;
    assert.ok(fs.existsSync(path.join(s.dir, 'data', 'projects', `${slug}.json`)));
    const d = await s.api('DELETE', `/projects/${slug}`);
    assert.equal(d.status, 204);
    assert.equal(d.text, '');
    assert.equal(fs.existsSync(path.join(s.dir, 'data', 'projects', `${slug}.json`)), false);
    assert.equal(fs.existsSync(path.join(s.dir, 'exports', slug)), false);
    assert.equal((await s.api('GET', `/projects/${slug}`)).status, 404);
  });
});

describe('tasks', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('create applies documented defaults', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', { title: 'Defaults' });
    assert.equal(r.status, 201);
    assert.equal(r.body.status, 'todo');
    assert.equal(r.body.priority, 'medium');
    // Unassigned, not the "TBD" sentinel: TBD is not a person, and assignees
    // now come from a roster.
    assert.equal(r.body.owner, '');
    assert.deepEqual(r.body.tags, []);
    assert.deepEqual(r.body.subtasks, []);
  });

  test('every invalid field is reported at once', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', {
      status: 'nonsense', priority: 'urgent', due: '2026-02-30', workstream: 'WS99',
    });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'validation_failed');
    const fields = r.body.error.details.map((d) => d.field).sort();
    assert.deepEqual(fields, ['due', 'priority', 'status', 'title', 'workstream']);
  });

  test('title is required on create but optional on patch', async () => {
    assert.equal((await s.api('POST', '/projects/seed/tasks', { owner: 'x' })).status, 422);
    const p = await s.api('PATCH', '/projects/seed/tasks/T1', { owner: 'x' });
    assert.equal(p.status, 200);
    assert.equal(p.body.title, 'First');
    assert.equal(p.body.owner, 'x');
  });

  test('an empty title is rejected', async () => {
    const r = await s.api('PATCH', '/projects/seed/tasks/T1', { title: '   ' });
    assert.equal(r.status, 422);
    assert.deepEqual(r.body.error.details, [{ field: 'title', message: 'must not be empty' }]);
  });

  test('a real but impossible date is rejected', async () => {
    const r = await s.api('PATCH', '/projects/seed/tasks/T1', { due: '2026-13-01' });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.details[0].field, 'due');
  });

  test('cancelling requires a reason, and clearing the status drops it', async () => {
    const bad = await s.api('PATCH', '/projects/seed/tasks/T1', { status: 'cancelled' });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error.details[0].field, 'cancelledReason');

    const ok = await s.api('PATCH', '/projects/seed/tasks/T1', { status: 'cancelled', cancelledReason: 'descoped' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.cancelledReason, 'descoped');

    const back = await s.api('PATCH', '/projects/seed/tasks/T1', { status: 'todo' });
    assert.equal(back.status, 200);
    assert.equal('cancelledReason' in back.body, false, 'stale reason must not linger');
  });

  test('workstream and milestone must exist in this project', async () => {
    const bad = await s.api('PATCH', '/projects/seed/tasks/T1', { milestone: 'M99' });
    assert.equal(bad.status, 422);
    assert.match(bad.body.error.details[0].message, /no such milestone/);
    const clear = await s.api('PATCH', '/projects/seed/tasks/T1', { milestone: '' });
    assert.equal(clear.status, 200);
    assert.equal(clear.body.milestone, '');
  });

  test('tags are de-duplicated case-insensitively and accept a CSV string', async () => {
    // The vocabulary is closed now, so the tags have to exist before use.
    for (const n of ['One', 'two', 'a', 'b']) await s.api('POST', '/projects/seed/tags', { name: n });

    const r = await s.api('POST', '/projects/seed/tasks', { title: 'Tagged', tags: ['One', 'one', ' two ', ''] });
    assert.equal(r.status, 201, JSON.stringify(r.body.error || {}));
    assert.deepEqual(r.body.tags, ['One', 'two'], 'the first casing wins and blanks are dropped');

    const r2 = await s.api('POST', '/projects/seed/tasks', { title: 'CSV tags', tags: 'a, b , a' });
    assert.equal(r2.status, 201, JSON.stringify(r2.body.error || {}));
    assert.deepEqual(r2.body.tags, ['a', 'b']);
  });

  test('subtasks get server-side ids and a boolean done', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', {
      title: 'With subtasks',
      subtasks: [{ text: 'one' }, { text: 'two', done: 'yes' }],
    });
    assert.equal(r.body.subtasks.length, 2);
    assert.match(r.body.subtasks[0].id, /^ST\d+$/);
    assert.equal(r.body.subtasks[1].done, true);
    assert.notEqual(r.body.subtasks[0].id, r.body.subtasks[1].id);
  });

  test('a subtask with no text is rejected', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', { title: 'Bad subtask', subtasks: [{ done: true }] });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.details[0].field, 'subtasks[0].text');
  });

  test('id is server-owned and not patchable', async () => {
    const r = await s.api('PATCH', '/projects/seed/tasks/T1', { id: 'HACKED', title: 'Still T1' });
    assert.equal(r.body.id, 'T1');
    assert.equal((await s.api('GET', '/projects/seed/tasks/HACKED')).status, 404);
  });

  test('filters, search and pagination', async () => {
    const all = await s.api('GET', '/projects/seed/tasks');
    assert.equal(all.body.total, all.body.tasks.length);
    assert.equal(all.body.limit, null);

    const done = await s.api('GET', '/projects/seed/tasks?status=done');
    assert.ok(done.body.tasks.every((t) => t.status === 'done'));

    const byWs = await s.api('GET', '/projects/seed/tasks?workstream=WS2');
    assert.ok(byWs.body.tasks.every((t) => t.workstream === 'WS2'));

    const byOwner = await s.api('GET', '/projects/seed/tasks?owner=OTHER');
    assert.ok(byOwner.body.total >= 1, 'owner match is case-insensitive');

    const byTag = await s.api('GET', '/projects/seed/tasks?tag=ALPHA');
    assert.ok(byTag.body.total >= 1, 'tag match is case-insensitive');

    const q = await s.api('GET', '/projects/seed/tasks?q=second');
    assert.ok(q.body.tasks.some((t) => t.title === 'Second'));

    const page = await s.api('GET', '/projects/seed/tasks?limit=1&offset=1');
    assert.equal(page.body.tasks.length, 1);
    assert.equal(page.body.limit, 1);
    assert.equal(page.body.offset, 1);
    // total describes the filtered set, not the page.
    assert.ok(page.body.total > 1);
  });

  test('delete then create does not recycle the id', async () => {
    const a = await s.api('POST', '/projects/seed/tasks', { title: 'Temp' });
    const id = a.body.id;
    assert.equal((await s.api('DELETE', `/projects/seed/tasks/${id}`)).status, 204);
    const b = await s.api('POST', '/projects/seed/tasks', { title: 'Next' });
    assert.notEqual(b.body.id, id, 'pre-v1 handed the deleted id to the next task');
  });

  test('unknown task is 404', async () => {
    assert.equal((await s.api('GET', '/projects/seed/tasks/T9999')).status, 404);
    assert.equal((await s.api('PATCH', '/projects/seed/tasks/T9999', { title: 'x' })).status, 404);
    assert.equal((await s.api('DELETE', '/projects/seed/tasks/T9999')).status, 404);
  });
});

describe('risks', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('create requires a risk statement and applies defaults', async () => {
    assert.equal((await s.api('POST', '/projects/seed/risks', {})).status, 422);
    const r = await s.api('POST', '/projects/seed/risks', { risk: 'Something bad' });
    assert.equal(r.status, 201);
    assert.equal(r.body.impact, 'medium');
    assert.equal(r.body.status, 'open');
  });

  // Pre-v1 did Object.assign(existing, body) with no validation whatsoever, so
  // any field name and any value was accepted and persisted.
  test('patch validates enums and ignores unknown fields', async () => {
    const bad = await s.api('PATCH', '/projects/seed/risks/R1', { status: 'exploded', impact: 'catastrophic' });
    assert.equal(bad.status, 422);
    assert.deepEqual(bad.body.error.details.map((d) => d.field).sort(), ['impact', 'status']);

    const ok = await s.api('PATCH', '/projects/seed/risks/R1', { status: 'mitigating', junk: 'nope' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.status, 'mitigating');
    assert.equal('junk' in ok.body, false, 'unknown fields must not be persisted');
  });

  test('openRisks stat excludes closed risks', async () => {
    // Self-contained: earlier tests in this suite may have added risks, so close
    // whatever is currently open rather than assuming a count.
    const all = (await s.api('GET', '/projects/seed/risks')).body.risks;
    const open = all.filter((r) => r.status !== 'closed');
    assert.ok(open.length > 0, 'precondition: at least one open risk');
    assert.equal((await s.api('GET', '/projects/seed')).body.openRisks, open.length);

    for (const r of open) {
      assert.equal((await s.api('PATCH', `/projects/seed/risks/${r.id}`, { status: 'closed' })).status, 200);
    }
    assert.equal((await s.api('GET', '/projects/seed')).body.openRisks, 0);
  });
});

describe('workstreams and milestones (new in v1)', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('workstreams support full CRUD', async () => {
    const c = await s.api('POST', '/projects/seed/workstreams', { name: 'New WS', owner: 'me', purpose: 'why' });
    assert.equal(c.status, 201);
    assert.match(c.body.id, /^WS\d+$/);
    assert.equal(c.headers.get('location'), `/api/v1/projects/seed/workstreams/${c.body.id}`);

    const p = await s.api('PATCH', `/projects/seed/workstreams/${c.body.id}`, { owner: 'you' });
    assert.equal(p.body.owner, 'you');
    assert.equal(p.body.name, 'New WS');

    assert.equal((await s.api('DELETE', `/projects/seed/workstreams/${c.body.id}`)).status, 204);
    assert.equal((await s.api('GET', `/projects/seed/workstreams/${c.body.id}`)).status, 404);
  });

  test('milestones support full CRUD and validate the target date', async () => {
    const bad = await s.api('POST', '/projects/seed/milestones', { name: 'Bad', target: 'soon' });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error.details[0].field, 'target');

    const c = await s.api('POST', '/projects/seed/milestones', { name: 'Beta', target: '2026-09-01' });
    assert.equal(c.status, 201);
    assert.equal(c.body.target, '2026-09-01');
    assert.equal((await s.api('DELETE', `/projects/seed/milestones/${c.body.id}`)).status, 204);
  });

  test('name is required on create', async () => {
    assert.equal((await s.api('POST', '/projects/seed/workstreams', { owner: 'x' })).status, 422);
    assert.equal((await s.api('POST', '/projects/seed/milestones', { exit: 'x' })).status, 422);
  });

  // Deleting a referenced workstream would leave tasks pointing at a vanished
  // id, which the Markdown/CSV exports render as a dangling reference.
  test('deleting a referenced workstream is refused with 409', async () => {
    const r = await s.api('DELETE', '/projects/seed/workstreams/WS1');
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'still_referenced');
    assert.match(r.body.error.message, /T1/);

    // Clear the reference, then the delete succeeds.
    await s.api('PATCH', '/projects/seed/tasks/T1', { workstream: '' });
    assert.equal((await s.api('DELETE', '/projects/seed/workstreams/WS1')).status, 204);
  });

  test('deleting a referenced milestone is refused with 409', async () => {
    const r = await s.api('DELETE', '/projects/seed/milestones/M1');
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'still_referenced');
  });
});


// A workstream or milestone is a container of work. Marking it complete, and
// optionally closing what is left inside it, is the tidy-up that otherwise
// means clicking through every task.
describe('completing a workstream or milestone', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  const mk = async (title, extra) =>
    (await s.api('POST', '/projects/seed/tasks', Object.assign({ title, workstream: 'WS1' }, extra))).body;

  test('workstreams and milestones start active', async () => {
    const ws = (await s.api('GET', '/projects/seed/workstreams')).body.workstreams;
    assert.ok(ws.every((w) => w.status === 'active'), 'seeded documents get a status');
    const ms = (await s.api('GET', '/projects/seed/milestones')).body.milestones;
    assert.ok(ms.every((m) => m.status === 'active'));
  });

  test('completing without closeTasks leaves the tasks alone', async () => {
    const t = await mk('still open');
    const r = await s.api('POST', '/projects/seed/workstreams/WS1/complete', {});
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'complete');
    assert.deepEqual(r.body.closed, []);
    // Reported so marking a container done over unfinished work is visible.
    assert.ok(r.body.stillOpen.includes(t.id));
    assert.equal((await s.api('GET', `/projects/seed/tasks/${t.id}`)).body.status, 'todo');
  });

  test('closeTasks moves the open ones to done', async () => {
    await s.api('POST', '/projects/seed/workstreams/WS1', { status: 'active' });
    const a = await mk('open a');
    const b = await mk('open b', { status: 'in_progress' });
    const r = await s.api('POST', '/projects/seed/workstreams/WS1/complete', { closeTasks: true });
    assert.equal(r.status, 200);
    assert.ok(r.body.closed.includes(a.id) && r.body.closed.includes(b.id));
    assert.deepEqual(r.body.stillOpen, [], 'nothing left open');
    assert.equal((await s.api('GET', `/projects/seed/tasks/${a.id}`)).body.status, 'done');
    assert.equal((await s.api('GET', `/projects/seed/tasks/${b.id}`)).body.status, 'done');
  });

  test('cancelled tasks are not swept into done', async () => {
    await s.api('POST', '/projects/seed/workstreams/WS1', { status: 'active' });
    const c = await mk('abandoned', { status: 'cancelled', cancelledReason: 'descoped' });
    const r = await s.api('POST', '/projects/seed/workstreams/WS1/complete', { closeTasks: true });
    assert.ok(!r.body.closed.includes(c.id), 'cancelled is a decision, not an omission');
    const after = (await s.api('GET', `/projects/seed/tasks/${c.id}`)).body;
    assert.equal(after.status, 'cancelled');
    assert.equal(after.cancelledReason, 'descoped');
  });

  test('a completed container can be reopened', async () => {
    const r = await s.api('PATCH', '/projects/seed/workstreams/WS1', { status: 'active' });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'active');
  });

  test('milestones complete the same way', async () => {
    const t = await s.api('POST', '/projects/seed/tasks', { title: 'ms task', milestone: 'M1' });
    const r = await s.api('POST', '/projects/seed/milestones/M1/complete', { closeTasks: true });
    assert.equal(r.status, 200);
    assert.ok(r.body.closed.includes(t.body.id));
  });

  test('an unknown container or a bad status is rejected', async () => {
    assert.equal((await s.api('POST', '/projects/seed/workstreams/WS999/complete', {})).status, 404);
    assert.equal((await s.api('POST', '/projects/seed/workstreams/WS1/complete', { status: 'finished' })).status, 422);
    assert.equal((await s.api('POST', '/projects/seed/workstreams/WS1/complete', { closeTasks: 'yes' })).status, 422);
  });
});

// Force applies to every guarded delete, not just tags.
describe('force delete: workstreams, milestones, people', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('a referenced workstream is refused, then force clears the reference', async () => {
    const t = await s.api('POST', '/projects/seed/tasks', { title: 'ws holder', workstream: 'WS2' });
    const refused = await s.api('DELETE', '/projects/seed/workstreams/WS2');
    assert.equal(refused.status, 409);
    assert.match(refused.body.error.message, /force=true/);

    const forced = await s.api('DELETE', '/projects/seed/workstreams/WS2?force=true');
    assert.equal(forced.status, 200);
    assert.ok(forced.body.cleared.includes(t.body.id));
    // The task survives with the reference cleared, not deleted.
    const after = await s.api('GET', `/projects/seed/tasks/${t.body.id}`);
    assert.equal(after.status, 200);
    assert.equal(after.body.workstream, '');
  });

  test('force clears a milestone reference the same way', async () => {
    const t = await s.api('POST', '/projects/seed/tasks', { title: 'ms holder', milestone: 'M1' });
    const forced = await s.api('DELETE', '/projects/seed/milestones/M1?force=true');
    assert.equal(forced.status, 200);
    assert.equal((await s.api('GET', `/projects/seed/tasks/${t.body.id}`)).body.milestone, '');
  });

  test('force removing a person unassigns them but keeps any co-assignee', async () => {
    await s.api('POST', '/people', { name: 'Leaver' });
    const solo = await s.api('POST', '/projects/seed/tasks', { title: 'solo', owner: 'Leaver' });
    const pair = await s.api('POST', '/projects/seed/tasks', { title: 'pair', owner: 'Leaver + Austen' });

    assert.equal((await s.api('DELETE', '/people/Leaver')).status, 409);
    const forced = await s.api('DELETE', '/people/Leaver?force=true');
    assert.equal(forced.status, 200);
    assert.equal(forced.body.unassigned, 2);

    assert.equal((await s.api('GET', `/projects/seed/tasks/${solo.body.id}`)).body.owner, '');
    // Only their name is stripped; the other assignee stays.
    assert.equal((await s.api('GET', `/projects/seed/tasks/${pair.body.id}`)).body.owner, 'Austen');
  });

  test('unforced deletes still return a bare 204 when unreferenced', async () => {
    const w = await s.api('POST', '/projects/seed/workstreams', { name: 'Spare WS' });
    const r = await s.api('DELETE', `/projects/seed/workstreams/${w.body.id}`);
    assert.equal(r.status, 204);
    assert.equal(r.text, '');
  });
});

describe('tags and export', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('tags list the available vocabulary, most-used first', async () => {
    // Pre-v1 this returned only the strings in use, which could not tell a
    // client what it was allowed to use.
    const r = await s.api('GET', '/projects/seed/tags');
    const names = r.body.tags.map((t) => t.name);
    assert.ok(names.includes('alpha') && names.includes('beta'));
    for (const t of r.body.tags) {
      assert.ok(t.scope === 'global' || t.scope === 'project');
      assert.equal(typeof t.uses, 'number');
    }
    const uses = r.body.tags.map((t) => t.uses);
    assert.deepEqual(uses, [...uses].sort((a, b) => b - a), 'most-used first');
  });

  test('export renders markdown and both CSVs', async () => {
    const md = await s.api('GET', '/projects/seed/export');
    assert.equal(md.status, 200);
    assert.match(md.headers.get('content-type'), /text\/markdown/);
    assert.match(md.text, /^# Seed Project — Tracker/);
    assert.match(md.text, /## Workstreams/);

    const tasks = await s.api('GET', '/projects/seed/export?format=tasks.csv');
    assert.match(tasks.headers.get('content-type'), /text\/csv/);
    assert.match(tasks.text.split('\n')[0], /^id,title,workstream/);

    const risks = await s.api('GET', '/projects/seed/export?format=risks.csv');
    assert.match(risks.text.split('\n')[0], /^id,risk,impact,status,mitigation$/);
  });

  test('an unknown export format is rejected', async () => {
    const r = await s.api('GET', '/projects/seed/export?format=pdf');
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'invalid_format');
  });

  test('saving rewrites the export files on disk', async () => {
    await s.api('POST', '/projects/seed/tasks', { title: 'Shows up in exports' });
    const md = fs.readFileSync(path.join(s.dir, 'exports', 'seed', 'TRACKER.md'), 'utf8');
    assert.match(md, /Shows up in exports/);
  });
});

describe('optimistic concurrency', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('reads expose an ETag for the project document', async () => {
    const st = await s.api('GET', '/projects/seed/state');
    assert.match(st.headers.get('etag'), /^"[0-9a-f]{32}"$/);
    const list = await s.api('GET', '/projects/seed/tasks');
    assert.equal(list.headers.get('etag'), st.headers.get('etag'));
  });

  test('a stale If-Match is refused with 412', async () => {
    const etag = (await s.api('GET', '/projects/seed/state')).headers.get('etag');

    const first = await s.api('PATCH', '/projects/seed/tasks/T1', { owner: 'winner' }, { 'If-Match': etag });
    assert.equal(first.status, 200);

    const second = await s.api('PATCH', '/projects/seed/tasks/T2', { owner: 'loser' }, { 'If-Match': etag });
    assert.equal(second.status, 412);
    assert.equal(second.body.error.code, 'precondition_failed');

    // The refused write must not have applied.
    const t2 = await s.api('GET', '/projects/seed/tasks/T2');
    assert.notEqual(t2.body.owner, 'loser');
  });

  test('If-Match: * always matches', async () => {
    const r = await s.api('PATCH', '/projects/seed/tasks/T1', { owner: 'star' }, { 'If-Match': '*' });
    assert.equal(r.status, 200);
  });

  test('If-Match also guards create and delete', async () => {
    const etag = (await s.api('GET', '/projects/seed/state')).headers.get('etag');
    await s.api('POST', '/projects/seed/tasks', { title: 'bump the version' });
    const create = await s.api('POST', '/projects/seed/tasks', { title: 'stale create' }, { 'If-Match': etag });
    assert.equal(create.status, 412);
    const del = await s.api('DELETE', '/projects/seed/tasks/T2', undefined, { 'If-Match': etag });
    assert.equal(del.status, 412);
  });
});

// The headline pre-v1 defect: concurrent mutations each read the project
// document at request start, so all but one were silently discarded -- while
// every caller still received HTTP 201 and, worse, duplicate ids.
describe('concurrent writes are not lost', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('20 parallel creates all persist with unique ids', async () => {
    const N = 20;
    const before = (await s.api('GET', '/projects/seed/tasks')).body.total;

    const results = await Promise.all(
      Array.from({ length: N }, (_, i) => s.api('POST', '/projects/seed/tasks', { title: `concurrent-${i}` }))
    );
    assert.ok(results.every((r) => r.status === 201), 'all accepted');

    const ids = results.map((r) => r.body.id);
    assert.equal(new Set(ids).size, N, 'every id is unique');

    const after = await s.api('GET', '/projects/seed/tasks');
    assert.equal(after.body.total, before + N, 'no writes lost');

    const titles = new Set(after.body.tasks.map((t) => t.title));
    for (let i = 0; i < N; i++) {
      assert.ok(titles.has(`concurrent-${i}`), `concurrent-${i} persisted`);
    }
  });

  test('parallel patches to different tasks all survive', async () => {
    const a = await s.api('POST', '/projects/seed/tasks', { title: 'patch-a' });
    const b = await s.api('POST', '/projects/seed/tasks', { title: 'patch-b' });
    await Promise.all([
      s.api('PATCH', `/projects/seed/tasks/${a.body.id}`, { owner: 'owner-a' }),
      s.api('PATCH', `/projects/seed/tasks/${b.body.id}`, { owner: 'owner-b' }),
    ]);
    assert.equal((await s.api('GET', `/projects/seed/tasks/${a.body.id}`)).body.owner, 'owner-a');
    assert.equal((await s.api('GET', `/projects/seed/tasks/${b.body.id}`)).body.owner, 'owner-b');
  });

  test('parallel project creation with the same name yields distinct slugs', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => s.api('POST', '/projects', { name: 'Race' }))
    );
    const slugs = results.map((r) => r.body.slug);
    assert.equal(new Set(slugs).size, 5, `slugs collided: ${slugs}`);
    const listed = (await s.api('GET', '/projects')).body.projects.map((p) => p.slug);
    for (const sl of slugs) assert.ok(listed.includes(sl), `${sl} is in the registry`);
  });
});

describe('resilience to hand-edited data', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  // The README tells you to stop the server and edit the JSON, so a document
  // missing whole collections is an expected input, not an exotic one.
  test('a project document missing collections still serves', async () => {
    fs.writeFileSync(
      path.join(s.dir, 'data', 'projects', 'seed.json'),
      JSON.stringify({ meta: { title: 'Sparse' } })
    );
    const st = await s.api('GET', '/projects/seed/state');
    assert.equal(st.status, 200);
    assert.deepEqual(st.body.tasks, []);
    assert.deepEqual(st.body.risks, []);

    const created = await s.api('POST', '/projects/seed/tasks', { title: 'works anyway' });
    assert.equal(created.status, 201);
    assert.equal(created.body.id, 'T1');
  });

  test('a corrupt project document is a 500 with a specific code, not a crash', async () => {
    fs.writeFileSync(path.join(s.dir, 'data', 'projects', 'seed.json'), 'not json at all');
    const r = await s.api('GET', '/projects/seed/state');
    assert.equal(r.status, 500);
    assert.equal(r.body.error.code, 'project_data_corrupt');
    // The process must still be alive and serving.
    assert.equal((await s.req('GET', '/healthz')).status, 200);
  });
});

// A PWA breaks silently: serve the manifest as the wrong type and the browser
// just declines to install, with nothing in the UI to show for it. These pin
// the parts that have no visible failure mode.
describe('PWA surface', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('the manifest is served as application/manifest+json', async () => {
    const r = await s.req('GET', '/manifest.webmanifest');
    assert.equal(r.status, 200);
    // Served as octet-stream, browsers ignore it and the app is not installable.
    assert.match(r.headers.get('content-type'), /application\/manifest\+json/);
  });

  test('the manifest has what an install prompt requires', async () => {
    const m = (await s.req('GET', '/manifest.webmanifest')).body;
    assert.equal(m.name, 'Sorties');
    assert.ok(m.short_name.length <= 12, 'short_name must survive a home screen label');
    assert.equal(m.start_url, '/');
    assert.equal(m.scope, '/');
    assert.equal(m.display, 'standalone');
    assert.match(m.theme_color, /^#[0-9a-f]{6}$/i);
    assert.match(m.background_color, /^#[0-9a-f]{6}$/i);
    // Installability needs a 192 and a 512; Android needs a maskable one or it
    // pastes the icon onto a white blob.
    const sizes = m.icons.map((i) => i.sizes);
    assert.ok(sizes.includes('192x192'), 'needs a 192');
    assert.ok(sizes.includes('512x512'), 'needs a 512');
    assert.ok(m.icons.some((i) => i.purpose === 'maskable'), 'needs a maskable icon');
  });

  test('every icon the manifest names actually exists, as a real PNG', async () => {
    const m = (await s.req('GET', '/manifest.webmanifest')).body;
    for (const icon of m.icons) {
      const res = await fetch(s.base + icon.src);
      assert.equal(res.status, 200, `${icon.src} is missing`);
      assert.equal(res.headers.get('content-type'), 'image/png');
      const buf = Buffer.from(await res.arrayBuffer());
      assert.equal(buf.subarray(0, 8).toString('binary'), '\x89PNG\r\n\x1a\n', `${icon.src} is not a PNG`);
      // Trust but verify the declared dimensions, read from the IHDR chunk.
      const w = buf.readUInt32BE(16);
      const h = buf.readUInt32BE(20);
      assert.equal(`${w}x${h}`, icon.sizes, `${icon.src} is ${w}x${h}, manifest says ${icon.sizes}`);
    }
  });

  test('the apple-touch-icon exists as a 180px PNG', async () => {
    // iOS ignores the manifest for the home-screen icon and will not take an
    // SVG, so this specific file has to be right or you get a screenshot.
    const res = await fetch(s.base + '/brand/logos/apple-touch-icon.png');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.readUInt32BE(16), 180);
    assert.equal(buf.readUInt32BE(20), 180);
  });

  test('the service worker is served as JavaScript from the root scope', async () => {
    const r = await s.req('GET', '/sw.js');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /javascript/);
    // Served from a subdirectory it could not control the whole app.
    assert.match(r.text, /addEventListener\('fetch'/);
  });

  test('the service worker never caches the API', async () => {
    const sw = (await s.req('GET', '/sw.js')).text;
    assert.match(sw, /\/api\//, 'must recognise API requests');
    assert.match(sw, /isApi/, 'must route them past the cache');
  });

  test('index.html carries the iOS and manifest tags', async () => {
    const html = (await s.req('GET', '/')).text;
    for (const needle of [
      'rel="manifest"',
      'apple-touch-icon',
      'apple-mobile-web-app-capable',
      'apple-mobile-web-app-title',
      'name="theme-color"',
      'viewport-fit=cover',
      "register('/sw.js')",
    ]) {
      assert.ok(html.includes(needle), `index.html is missing ${needle}`);
    }
  });

  test('the removed "last updated" element is gone', async () => {
    const html = (await s.req('GET', '/')).text;
    assert.ok(!html.includes('id="updated"'));
    const js = (await s.req('GET', '/app.js')).text;
    assert.ok(!js.includes("$('#updated')"), 'no dangling reference to the removed node');
  });

  test('every statically wired element exists in index.html', async () => {
    const html = (await s.req('GET', '/')).text;
    const js = (await s.req('GET', '/app.js')).text;
    const ids = new Set(Array.from(html.matchAll(/\bid=["']([^"']+)/g), (match) => match[1]));
    const wiredIds = new Set(Array.from(js.matchAll(/\$\(["']#([\w-]+)["']\)/g), (match) => match[1]));
    const missing = Array.from(wiredIds).filter((id) => !ids.has(id)).sort();
    assert.deepEqual(missing, [], 'app.js references elements absent from index.html');
  });
});


// Tags are a closed vocabulary: free text is what produced 44 distinct tags
// across 67 tasks, 18 of them used exactly once.

// Ids, workstreams, milestones and tags are all project-scoped, so a task
// cannot be carried across a project boundary unchanged. What cannot come with
// it must be reported, not dropped quietly.
describe('moving and copying a task between projects', () => {
  let s;
  before(async () => {
    s = await startServer();
    await s.api('POST', '/projects', { name: 'Target' });
    // Target shares one workstream NAME with seed, and one tag.
    await s.api('POST', '/projects/target/workstreams', { name: 'Platform' });
    await s.api('POST', '/projects/target/tags', { name: 'alpha' });
  });
  after(() => s.stop());

  const mkTask = (extra) => s.api('POST', '/projects/seed/tasks',
    Object.assign({ title: 'transfer me', workstream: 'WS1', milestone: 'M1', tags: ['alpha', 'beta'],
                    subtasks: [{ text: 'step' }] }, extra));

  test('copy leaves the original in place and creates a new task', async () => {
    const src = await mkTask({ title: 'copy me' });
    const r = await s.api('POST', `/projects/seed/tasks/${src.body.id}/transfer`,
      { target: 'target', mode: 'copy' });
    assert.equal(r.status, 201);
    assert.equal(r.body.mode, 'copy');
    assert.equal((await s.api('GET', `/projects/seed/tasks/${src.body.id}`)).status, 200, 'original survives');
    assert.equal((await s.api('GET', `/projects/target/tasks/${r.body.task.id}`)).status, 200);
    assert.equal(r.body.task.title, 'copy me');
  });

  test('move removes the original', async () => {
    const src = await mkTask({ title: 'move me' });
    const r = await s.api('POST', `/projects/seed/tasks/${src.body.id}/transfer`, { target: 'target' });
    assert.equal(r.body.mode, 'move', 'move is the default');
    assert.equal((await s.api('GET', `/projects/seed/tasks/${src.body.id}`)).status, 404);
    assert.equal((await s.api('GET', `/projects/target/tasks/${r.body.task.id}`)).status, 200);
  });

  test('the task gets a fresh id from the target sequence', async () => {
    const src = await mkTask({ title: 'renumber' });
    const r = await s.api('POST', `/projects/seed/tasks/${src.body.id}/transfer`, { target: 'target', mode: 'copy' });
    // Ids are per-project, so reusing the source id could collide with a task
    // that already exists in the target.
    const targetIds = (await s.api('GET', '/projects/target/tasks')).body.tasks.map((t) => t.id);
    assert.equal(new Set(targetIds).size, targetIds.length, 'no duplicate ids in the target');
    assert.ok(targetIds.includes(r.body.task.id));
  });

  test('a workstream is re-pointed when the target has one of the same name', async () => {
    const src = await mkTask({ title: 'remap ws' });
    const r = await s.api('POST', `/projects/seed/tasks/${src.body.id}/transfer`, { target: 'target', mode: 'copy' });
    assert.equal(r.body.report.remappedWorkstream.name, 'Platform');
    const moved = (await s.api('GET', `/projects/target/tasks/${r.body.task.id}`)).body;
    const ws = (await s.api('GET', '/projects/target/workstreams')).body.workstreams.find((w) => w.name === 'Platform');
    assert.equal(moved.workstream, ws.id, 'points at the TARGET id, not the source one');
  });

  test('a milestone with no counterpart is cleared and reported', async () => {
    const src = await mkTask({ title: 'clear ms' });
    const r = await s.api('POST', `/projects/seed/tasks/${src.body.id}/transfer`, { target: 'target', mode: 'copy' });
    assert.equal(r.body.report.clearedMilestone, 'Alpha', 'names what was lost');
    assert.equal(r.body.task.milestone, '');
  });

  test('tags outside the target vocabulary are dropped and reported', async () => {
    const src = await mkTask({ title: 'tags' });
    const r = await s.api('POST', `/projects/seed/tasks/${src.body.id}/transfer`, { target: 'target', mode: 'copy' });
    assert.deepEqual(r.body.task.tags, ['alpha'], 'only the tag the target knows');
    assert.deepEqual(r.body.report.droppedTags, ['beta']);
    // And the result must be valid in the target: re-saving it must not 422.
    assert.equal((await s.api('PATCH', `/projects/target/tasks/${r.body.task.id}`, { owner: 'x' })).status, 200);
  });

  test('subtasks come across with target-scoped ids', async () => {
    const src = await mkTask({ title: 'subs' });
    const r = await s.api('POST', `/projects/seed/tasks/${src.body.id}/transfer`, { target: 'target', mode: 'copy' });
    assert.equal(r.body.task.subtasks.length, 1);
    assert.equal(r.body.task.subtasks[0].text, 'step');
    // The id is reallocated from the TARGET's sequence. It may coincide with
    // the source's by chance -- both count from 1 -- so the invariant to assert
    // is uniqueness within the target, not difference from the source.
    const all = (await s.api('GET', '/projects/target/tasks')).body.tasks
      .flatMap((t) => (t.subtasks || []).map((x) => x.id));
    assert.equal(new Set(all).size, all.length, `duplicate subtask ids in target: ${all}`);
  });

  test('transferring to the same project is refused', async () => {
    const src = await mkTask({ title: 'self' });
    const r = await s.api('POST', `/projects/seed/tasks/${src.body.id}/transfer`, { target: 'seed' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'same_project');
  });

  test('unknown target, unknown task and a bad mode are all rejected', async () => {
    const src = await mkTask({ title: 'bad args' });
    assert.equal((await s.api('POST', `/projects/seed/tasks/${src.body.id}/transfer`, { target: 'ghost' })).status, 404);
    assert.equal((await s.api('POST', '/projects/seed/tasks/T9999/transfer', { target: 'target' })).status, 404);
    assert.equal((await s.api('POST', `/projects/seed/tasks/${src.body.id}/transfer`, { target: 'target', mode: 'teleport' })).status, 422);
    assert.equal((await s.api('POST', `/projects/seed/tasks/${src.body.id}/transfer`, {})).status, 422);
  });

  test('a failed move leaves the source untouched', async () => {
    const src = await mkTask({ title: 'atomic' });
    await s.api('POST', `/projects/seed/tasks/${src.body.id}/transfer`, { target: 'ghost' });
    assert.equal((await s.api('GET', `/projects/seed/tasks/${src.body.id}`)).status, 200);
  });

  test('concurrent moves in opposite directions do not deadlock', async () => {
    const a = await mkTask({ title: 'a-to-b' });
    const b = await s.api('POST', '/projects/target/tasks', { title: 'b-to-a' });
    // Locks are taken in a stable order; without that these two could wedge.
    const [r1, r2] = await Promise.all([
      s.api('POST', `/projects/seed/tasks/${a.body.id}/transfer`, { target: 'target' }),
      s.api('POST', `/projects/target/tasks/${b.body.id}/transfer`, { target: 'seed' }),
    ]);
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
  });
});


// Assignees are a roster, not free text. The field is routinely plural, and
// free text let one pair be stored two ways ("Austen + SOSi" / "SOSi + Austen").

// Tags are namespaced (si:sosi, isv:poolside). Exact matching alone would mean
// one query per namespace to see all partner-touching work.
describe('namespaced tag filtering', () => {
  let s;
  before(async () => {
    s = await startServer();
    for (const n of ['si:sosi', 'isv:poolside', 'isv:rapidfort', 'var:flywheel', 'plain']) {
      await s.api('POST', '/projects/seed/tags', { name: n });
    }
    await s.api('POST', '/projects/seed/tasks', { title: 'with si', tags: ['si:sosi'] });
    await s.api('POST', '/projects/seed/tasks', { title: 'with isv a', tags: ['isv:poolside'] });
    await s.api('POST', '/projects/seed/tasks', { title: 'with isv b', tags: ['isv:rapidfort'] });
    await s.api('POST', '/projects/seed/tasks', { title: 'with var', tags: ['var:flywheel'] });
    await s.api('POST', '/projects/seed/tasks', { title: 'plain only', tags: ['plain'] });
  });
  after(() => s.stop());

  const count = async (q) => (await s.api('GET', `/projects/seed/tasks?tag=${encodeURIComponent(q)}`)).body.total;

  test('an exact tag still matches exactly', async () => {
    assert.equal(await count('si:sosi'), 1);
    assert.equal(await count('plain'), 1);
  });

  test('ns:* matches one namespace', async () => {
    assert.equal(await count('isv:*'), 2, 'both ISVs');
    assert.equal(await count('si:*'), 1);
    assert.equal(await count('var:*'), 1);
  });

  test('the API reports each tag\'s namespace and the set in use', async () => {
    // Derived server-side so the convention has one definition -- an agent
    // reading the API groups the same way the UI draws.
    const r = await s.api('GET', '/projects/seed/tags');
    const byName = Object.fromEntries(r.body.tags.map((t) => [t.name, t]));
    assert.equal(byName['si:sosi'].namespace, 'si');
    assert.equal(byName['isv:poolside'].namespace, 'isv');
    assert.equal(byName['plain'].namespace, null, 'an un-namespaced tag has none');
    assert.deepEqual(r.body.namespaces.sort(), ['isv', 'si', 'var']);
  });

  test('*:* matches every namespaced tag but not plain ones', async () => {
    assert.equal(await count('*:*'), 4, 'si + 2 isv + var, not the plain-only task');
  });

  test('a namespace prefix without the glob is not a partial match', async () => {
    // "isv" must not silently behave like "isv:*" -- an exact filter that
    // matches nothing is honest; one that quietly broadens is not.
    assert.equal(await count('isv'), 0);
  });

  test('globs are case-insensitive like exact matches', async () => {
    assert.equal(await count('ISV:*'), 2);
  });
});

describe('assignee roster', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('the roster lists everyone with a task count', async () => {
    const r = await s.api('GET', '/people');
    assert.equal(r.status, 200);
    const austen = r.body.people.find((p) => p.name === 'Austen');
    assert.ok(austen, 'seeded from the fixture');
    assert.equal(typeof austen.tasks, 'number');
  });

  test('an unregistered assignee is refused, and the error lists who is known', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', { title: 'x', owner: 'Nobody' });
    assert.equal(r.status, 422);
    const msg = r.body.error.details[0].message;
    assert.match(msg, /unknown assignee: "Nobody"/);
    assert.match(msg, /Known: /);
  });

  test('a plural assignee is stored in one canonical order', async () => {
    const a = await s.api('POST', '/projects/seed/tasks', { title: 'pair a', owner: 'Austen + Other' });
    const b = await s.api('POST', '/projects/seed/tasks', { title: 'pair b', owner: 'Other + Austen' });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    // The whole point: the two spellings collapse to one stored value.
    assert.equal(a.body.owner, b.body.owner);
  });

  test('duplicates and spacing in the input are normalised', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', { title: 'dupes', owner: '  Austen+Austen +  Other ' });
    assert.equal(r.status, 201);
    assert.equal(r.body.owner.split(' + ').length, 2, 'de-duplicated');
    assert.ok(r.body.owner.includes('Austen') && r.body.owner.includes('Other'));
  });

  test('assignee matching is case-insensitive but stores the roster casing', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', { title: 'caps', owner: 'aUsTeN' });
    assert.equal(r.status, 201);
    assert.equal(r.body.owner, 'Austen');
  });

  test('empty means unassigned and is always allowed', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', { title: 'nobody', owner: '' });
    assert.equal(r.status, 201);
    assert.equal(r.body.owner, '');
  });

  test('registering adds to the roster; duplicates conflict', async () => {
    assert.equal((await s.api('POST', '/people', { name: 'Newbie' })).status, 201);
    assert.equal((await s.api('POST', '/projects/seed/tasks', { title: 'ok', owner: 'Newbie' })).status, 201);
    assert.equal((await s.api('POST', '/people', { name: 'newbie' })).status, 409);
  });

  test('a name may not contain the separator', async () => {
    const r = await s.api('POST', '/people', { name: 'A + B' });
    assert.equal(r.status, 422);
    assert.match(r.body.error.details[0].message, /\+/);
  });

  test('someone still assigned cannot be deleted', async () => {
    await s.api('POST', '/people', { name: 'Busy' });
    await s.api('POST', '/projects/seed/tasks', { title: 'held', owner: 'Busy' });
    const r = await s.api('DELETE', '/people/Busy');
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'still_referenced');
  });

  test('an unassigned person deletes cleanly', async () => {
    await s.api('POST', '/people', { name: 'Spare' });
    assert.equal((await s.api('DELETE', '/people/Spare')).status, 204);
    assert.ok(!(await s.api('GET', '/people')).body.people.some((p) => p.name === 'Spare'));
  });

  test('meta advertises the roster so a client need not guess', async () => {
    const r = await s.api('GET', '/meta');
    assert.ok(Array.isArray(r.body.people));
    assert.ok(r.body.people.includes('Austen'));
  });
});

describe('tag vocabulary', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('a legacy project is seeded from the tags its tasks already use', async () => {
    // The fixture's tasks carry alpha/beta but the document has no tag list.
    // Without seeding, enabling the closed vocabulary would invalidate them.
    const r = await s.api('GET', '/projects/seed/tags');
    const names = r.body.tags.map((t) => t.name).sort();
    assert.ok(names.includes('alpha'), `expected alpha in ${names}`);
    assert.ok(names.includes('beta'));
    // And they must still be saveable.
    const patched = await s.api('PATCH', '/projects/seed/tasks/T2', { tags: ['alpha', 'beta'] });
    assert.equal(patched.status, 200);
  });

  test('listing reports scope, usage, and what is unused or used once', async () => {
    const r = await s.api('GET', '/projects/seed/tags');
    assert.equal(r.status, 200);
    const alpha = r.body.tags.find((t) => t.name === 'alpha');
    assert.equal(alpha.scope, 'project');
    assert.equal(alpha.uses, 2, 'T1 and T2 both carry alpha');
    assert.ok(Array.isArray(r.body.singletons));
    assert.ok(r.body.singletons.includes('beta'), 'beta is on one task');
  });

  test('an unknown tag is rejected with a suggestion', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', { title: 'typo', tags: ['alpah'] });
    assert.equal(r.status, 422);
    const msg = r.body.error.details[0].message;
    assert.match(msg, /unknown tag "alpah"/);
    assert.match(msg, /did you mean "alpha"/);
  });

  test('an unknown tag with no near match still explains how to register it', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', { title: 'novel', tags: ['zzzzzzzzz'] });
    assert.equal(r.status, 422);
    assert.match(r.body.error.details[0].message, /register it first/);
  });

  test('a task may carry at most four tags', async () => {
    for (const n of ['t1', 't2', 't3', 't4', 't5']) {
      await s.api('POST', '/projects/seed/tags', { name: n });
    }
    const four = await s.api('POST', '/projects/seed/tasks', { title: 'four', tags: ['t1', 't2', 't3', 't4'] });
    assert.equal(four.status, 201);
    const five = await s.api('POST', '/projects/seed/tasks', { title: 'five', tags: ['t1', 't2', 't3', 't4', 't5'] });
    assert.equal(five.status, 422);
    assert.match(five.body.error.details[0].message, /at most 4 tags/);
  });

  test('tag matching is case-insensitive', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', { title: 'caps', tags: ['ALPHA'] });
    assert.equal(r.status, 201, JSON.stringify(r.body.error || {}));
  });

  test('a global tag is usable from any project', async () => {
    const g = await s.api('POST', '/tags', { name: 'shipped', description: 'done and out' });
    assert.equal(g.status, 201);
    assert.equal(g.body.scope, 'global');

    await s.api('POST', '/projects', { name: 'Other' });
    for (const slug of ['seed', 'other']) {
      const r = await s.api('POST', `/projects/${slug}/tasks`, { title: 'uses global', tags: ['shipped'] });
      assert.equal(r.status, 201, `${slug} should accept a global tag`);
    }
  });

  test('a project tag is not visible to other projects', async () => {
    await s.api('POST', '/projects/seed/tags', { name: 'seed-only' });
    await s.api('POST', '/projects', { name: 'Stranger' });
    const r = await s.api('POST', '/projects/stranger/tasks', { title: 'nope', tags: ['seed-only'] });
    assert.equal(r.status, 422);
    assert.match(r.body.error.details[0].message, /unknown tag/);
  });

  test('duplicate registration is a conflict, not a silent no-op', async () => {
    await s.api('POST', '/projects/seed/tags', { name: 'dupe' });
    const again = await s.api('POST', '/projects/seed/tags', { name: 'DUPE' });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'tag_exists');
  });

  test('a tag may be namespaced with a colon', async () => {
    // vendor:/partner: keep an orthogonal dimension out of the assignee field.
    const r = await s.api('POST', '/projects/seed/tags', { name: 'vendor:acme' });
    assert.equal(r.status, 201);
    const t = await s.api('POST', '/projects/seed/tasks', { title: 'vendored', tags: ['vendor:acme'] });
    assert.deepEqual(t.body.tags, ['vendor:acme']);
  });

  test('tag names are validated', async () => {
    for (const bad of ['', '   ', 'has/slash', 'x'.repeat(41)]) {
      const r = await s.api('POST', '/projects/seed/tags', { name: bad });
      assert.equal(r.status, 422, `expected rejection for ${JSON.stringify(bad)}`);
    }
  });

  test('a tag still in use is not deleted by accident', async () => {
    await s.api('POST', '/projects/seed/tags', { name: 'in-use' });
    await s.api('POST', '/projects/seed/tasks', { title: 'holder', tags: ['in-use'] });
    const r = await s.api('DELETE', '/projects/seed/tags/in-use');
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'still_referenced');
    // The refusal has to name the way forward, or it is a dead end.
    assert.match(r.body.error.message, /force=true/);
  });

  test('force deletes a project tag and untags the tasks carrying it', async () => {
    await s.api('POST', '/projects/seed/tags', { name: 'doomed' });
    const a = await s.api('POST', '/projects/seed/tasks', { title: 'a', tags: ['doomed', 'alpha'] });
    const b = await s.api('POST', '/projects/seed/tasks', { title: 'b', tags: ['doomed'] });

    const r = await s.api('DELETE', '/projects/seed/tags/doomed?force=true');
    assert.equal(r.status, 200);
    assert.equal(r.body.untagged, 2);

    // Tasks survive; only the tag leaves them.
    assert.deepEqual((await s.api('GET', `/projects/seed/tasks/${a.body.id}`)).body.tags, ['alpha']);
    assert.deepEqual((await s.api('GET', `/projects/seed/tasks/${b.body.id}`)).body.tags, []);
    assert.ok(!(await s.api('GET', '/projects/seed/tags')).body.tags.some((t) => t.name === 'doomed'));
  });

  test('force on an unused tag still works and reports zero', async () => {
    await s.api('POST', '/projects/seed/tags', { name: 'untouched' });
    const r = await s.api('DELETE', '/projects/seed/tags/untouched?force=true');
    assert.equal(r.status, 200);
    assert.equal(r.body.untagged, 0);
  });

  test('force deletes a global tag across every project', async () => {
    await s.api('POST', '/tags', { name: 'everywhere' });
    await s.api('POST', '/projects', { name: 'Far' });
    const a = await s.api('POST', '/projects/seed/tasks', { title: 'here', tags: ['everywhere'] });
    const b = await s.api('POST', '/projects/far/tasks', { title: 'there', tags: ['everywhere'] });

    const r = await s.api('DELETE', '/tags/everywhere?force=true');
    assert.equal(r.status, 200);
    assert.equal(r.body.untagged, 2, 'both projects');
    assert.deepEqual((await s.api('GET', `/projects/seed/tasks/${a.body.id}`)).body.tags, []);
    assert.deepEqual((await s.api('GET', `/projects/far/tasks/${b.body.id}`)).body.tags, []);
  });

  test('deleting without force still returns a bare 204 when unused', async () => {
    await s.api('POST', '/projects/seed/tags', { name: 'quiet' });
    const r = await s.api('DELETE', '/projects/seed/tags/quiet');
    assert.equal(r.status, 204);
    assert.equal(r.text, '');
  });

  test('an unused tag deletes cleanly', async () => {
    await s.api('POST', '/projects/seed/tags', { name: 'ephemeral' });
    assert.equal((await s.api('DELETE', '/projects/seed/tags/ephemeral')).status, 204);
    const names = (await s.api('GET', '/projects/seed/tags')).body.tags.map((t) => t.name);
    assert.ok(!names.includes('ephemeral'));
  });

  test('deleting a global tag from the project endpoint says where it lives', async () => {
    await s.api('POST', '/tags', { name: 'universal-thing' });
    const r = await s.api('DELETE', '/projects/seed/tags/universal-thing');
    assert.equal(r.status, 404);
    assert.match(r.body.error.message, /is global, not project-scoped/);
  });

  test('the global list reports usage across every project', async () => {
    const r = await s.api('GET', '/tags');
    assert.equal(r.status, 200);
    const shipped = r.body.tags.find((t) => t.name === 'shipped');
    assert.equal(shipped.uses, 2, 'used once in each of two projects');
  });
});


// Renaming is the only way to change a tag that is in use: deletion is refused
// while any task carries it, so without a cascading rename a typo is permanent.
describe('tag management: rename, merge, promote, demote', () => {
  let s;
  before(async () => {
    s = await startServer();
    await s.api('POST', '/projects', { name: 'Second' });
  });
  after(() => s.stop());

  test('renaming a project tag retags every task carrying it', async () => {
    await s.api('POST', '/projects/seed/tags', { name: 'tyop' });
    const t1 = await s.api('POST', '/projects/seed/tasks', { title: 'a', tags: ['tyop'] });
    const t2 = await s.api('POST', '/projects/seed/tasks', { title: 'b', tags: ['tyop', 'alpha'] });

    const r = await s.api('PATCH', '/projects/seed/tags/tyop', { name: 'typo' });
    assert.equal(r.status, 200);
    assert.equal(r.body.name, 'typo');

    assert.deepEqual((await s.api('GET', `/projects/seed/tasks/${t1.body.id}`)).body.tags, ['typo']);
    assert.deepEqual((await s.api('GET', `/projects/seed/tasks/${t2.body.id}`)).body.tags, ['typo', 'alpha']);
    const names = (await s.api('GET', '/projects/seed/tags')).body.tags.map((x) => x.name);
    assert.ok(names.includes('typo') && !names.includes('tyop'));
  });

  test('renaming onto an existing tag merges them and de-duplicates', async () => {
    await s.api('POST', '/projects/seed/tags', { name: 'keepme' });
    await s.api('POST', '/projects/seed/tags', { name: 'dropme' });
    const both = await s.api('POST', '/projects/seed/tasks', { title: 'has both', tags: ['keepme', 'dropme'] });
    const onlyOld = await s.api('POST', '/projects/seed/tasks', { title: 'has old', tags: ['dropme'] });

    const r = await s.api('PATCH', '/projects/seed/tags/dropme', { name: 'keepme' });
    assert.equal(r.status, 200);
    assert.equal(r.body.merged, true);

    // The task carrying both must end up with one, not a duplicate pair.
    assert.deepEqual((await s.api('GET', `/projects/seed/tasks/${both.body.id}`)).body.tags, ['keepme']);
    assert.deepEqual((await s.api('GET', `/projects/seed/tasks/${onlyOld.body.id}`)).body.tags, ['keepme']);
    const names = (await s.api('GET', '/projects/seed/tags')).body.tags.map((x) => x.name);
    assert.ok(!names.includes('dropme'), 'the merged-away entry is gone');
  });

  test('promoting a project tag makes it usable everywhere', async () => {
    await s.api('POST', '/projects/seed/tags', { name: 'promoteme' });
    // Before promotion the other project cannot use it.
    assert.equal((await s.api('POST', '/projects/second/tasks', { title: 'x', tags: ['promoteme'] })).status, 422);

    const r = await s.api('PATCH', '/projects/seed/tags/promoteme', { scope: 'global' });
    assert.equal(r.status, 200);
    assert.equal(r.body.scope, 'global');

    assert.equal((await s.api('POST', '/projects/second/tasks', { title: 'x', tags: ['promoteme'] })).status, 201);
    const seedView = (await s.api('GET', '/projects/seed/tags')).body.tags.find((t) => t.name === 'promoteme');
    assert.equal(seedView.scope, 'global', 'the origin project now sees it as global, not its own');
  });

  test('promoting cleans up redundant local copies in other projects', async () => {
    await s.api('POST', '/projects/seed/tags', { name: 'dupe-name' });
    await s.api('POST', '/projects/second/tags', { name: 'dupe-name' });
    const r = await s.api('PATCH', '/projects/seed/tags/dupe-name', { scope: 'global' });
    assert.equal(r.status, 200);
    // Two definitions of one tag means two places to edit it; the promotion
    // leaves exactly one.
    assert.ok(r.body.localCopiesRemoved.includes('second'), JSON.stringify(r.body));
    const secondTags = (await s.api('GET', '/projects/second/tags')).body.tags.filter((t) => t.name === 'dupe-name');
    assert.equal(secondTags.length, 1);
    assert.equal(secondTags[0].scope, 'global');
  });

  test('demoting a global tag to one project works when only that project uses it', async () => {
    await s.api('POST', '/tags', { name: 'demoteme' });
    await s.api('POST', '/projects/seed/tasks', { title: 'uses it', tags: ['demoteme'] });
    const r = await s.api('PATCH', '/tags/demoteme', { scope: 'project', slug: 'seed' });
    assert.equal(r.status, 200);
    assert.equal(r.body.demotedTo, 'seed');
    assert.equal((await s.api('GET', '/projects/seed/tags')).body.tags.find((t) => t.name === 'demoteme').scope, 'project');
    // And it is no longer available to the other project.
    assert.equal((await s.api('POST', '/projects/second/tasks', { title: 'y', tags: ['demoteme'] })).status, 422);
  });

  test('demoting is refused while another project still uses the tag', async () => {
    await s.api('POST', '/tags', { name: 'shared-tag' });
    await s.api('POST', '/projects/seed/tasks', { title: 'seed uses', tags: ['shared-tag'] });
    await s.api('POST', '/projects/second/tasks', { title: 'second uses', tags: ['shared-tag'] });

    const r = await s.api('PATCH', '/tags/shared-tag', { scope: 'project', slug: 'seed' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'still_referenced');
    // Naming the offenders is the point -- otherwise you cannot act on it.
    assert.match(r.body.error.message, /second\//);
    // And nothing moved.
    assert.equal((await s.api('GET', '/projects/second/tags')).body.tags.find((t) => t.name === 'shared-tag').scope, 'global');
  });

  test('a global rename cascades across every project', async () => {
    await s.api('POST', '/tags', { name: 'globl' });
    const a = await s.api('POST', '/projects/seed/tasks', { title: 'a', tags: ['globl'] });
    const b = await s.api('POST', '/projects/second/tasks', { title: 'b', tags: ['globl'] });
    const r = await s.api('PATCH', '/tags/globl', { name: 'global-fixed' });
    assert.equal(r.status, 200);
    assert.deepEqual((await s.api('GET', `/projects/seed/tasks/${a.body.id}`)).body.tags, ['global-fixed']);
    assert.deepEqual((await s.api('GET', `/projects/second/tasks/${b.body.id}`)).body.tags, ['global-fixed']);
  });

  test('description can be set without touching the name', async () => {
    await s.api('POST', '/tags', { name: 'described' });
    const r = await s.api('PATCH', '/tags/described', { description: 'what it means' });
    assert.equal(r.status, 200);
    assert.equal((await s.api('GET', '/tags')).body.tags.find((t) => t.name === 'described').description, 'what it means');
  });

  test('scope changes validate their arguments', async () => {
    await s.api('POST', '/tags', { name: 'argcheck' });
    assert.equal((await s.api('PATCH', '/tags/argcheck', { scope: 'project' })).status, 422, 'demote needs a slug');
    assert.equal((await s.api('PATCH', '/tags/nope', { description: 'x' })).status, 404);
    assert.equal((await s.api('PATCH', '/projects/seed/tags/alpha', { name: 'bad/name' })).status, 422);
  });
});

describe('overview (dashboard rollup)', () => {
  let s;
  // Dates are computed relative to the server's "today" so the suite does not
  // rot: a fixture with hardcoded dates would silently stop testing "overdue"
  // once the calendar passed it.
  const shift = (days) => {
    const d = new Date();
    d.setDate(d.getDate() + days);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };

  before(async () => {
    s = await startServer();
    await s.api('POST', '/projects', { name: 'Dash' });
    const mk = (body) => s.api('POST', '/projects/dash/tasks', body);
    await mk({ title: 'late one', due: shift(-5) });
    await mk({ title: 'late two', due: shift(-1), priority: 'high' });
    await mk({ title: 'due today', due: shift(0) });
    await mk({ title: 'due in 3', due: shift(3) });
    await mk({ title: 'far future', due: shift(60) });
    await mk({ title: 'no date at all' });
    await mk({ title: 'done but late', due: shift(-9), status: 'done' });
    await mk({ title: 'cancelled but late', due: shift(-9), status: 'cancelled', cancelledReason: 'dropped' });
    await mk({ title: 'blocked one', status: 'blocked' });
    await s.api('POST', '/projects/dash/risks', { risk: 'low one', impact: 'low' });
    await s.api('POST', '/projects/dash/risks', { risk: 'high one', impact: 'high' });
    await s.api('POST', '/projects/dash/risks', { risk: 'closed one', status: 'closed' });
  });
  after(() => s.stop());

  test('reports today and the requested horizon', async () => {
    const r = await s.api('GET', '/overview?horizonDays=7');
    assert.equal(r.status, 200);
    assert.equal(r.body.today, shift(0));
    assert.equal(r.body.horizonDays, 7);
  });

  test('classifies overdue, due-soon and out-of-horizon correctly', async () => {
    const { body } = await s.api('GET', '/overview?horizonDays=7&limit=50');
    const titles = (list) => list.items.filter((i) => i.slug === 'dash').map((i) => i.title).sort();

    assert.deepEqual(titles(body.attention.overdue), ['late one', 'late two']);
    assert.deepEqual(titles(body.attention.dueSoon), ['due in 3', 'due today']);
  });

  test('done and cancelled tasks are never overdue, whatever their date', async () => {
    const { body } = await s.api('GET', '/overview?limit=50');
    const all = body.attention.overdue.items.map((i) => i.title);
    assert.ok(!all.includes('done but late'));
    assert.ok(!all.includes('cancelled but late'));
  });

  test('a wider horizon pulls in more work', async () => {
    const narrow = await s.api('GET', '/overview?horizonDays=7');
    const wide = await s.api('GET', '/overview?horizonDays=90');
    assert.ok(wide.body.totals.dueSoon > narrow.body.totals.dueSoon,
      'the task 60 days out should only appear in the wider horizon');
  });

  test('overdue is sorted soonest-first and risks by impact', async () => {
    const { body } = await s.api('GET', '/overview?limit=50');
    const dues = body.attention.overdue.items.map((i) => i.due);
    assert.deepEqual(dues, [...dues].sort());
    const impacts = body.attention.risks.items.filter((r) => r.slug === 'dash').map((r) => r.impact);
    assert.equal(impacts[0], 'high', 'highest impact first');
  });

  test('closed risks are excluded', async () => {
    const { body } = await s.api('GET', '/overview?limit=50');
    assert.ok(!body.attention.risks.items.some((r) => r.risk === 'closed one'));
  });

  test('lists are capped but report the true total', async () => {
    const full = await s.api('GET', '/overview?horizonDays=7&limit=50');
    const dashOverdue = full.body.attention.overdue.items.filter((i) => i.slug === 'dash').length;
    assert.equal(dashOverdue, 2, 'dash fixture contributes two overdue tasks');

    const { body } = await s.api('GET', '/overview?horizonDays=7&limit=1');
    assert.equal(body.attention.overdue.items.length, 1);
    // Seed (or other) projects may also contribute overdue rows depending on
    // the calendar; the contract under test is cap vs total, not a fixed count.
    assert.equal(body.attention.overdue.total, body.totals.overdue,
      'total is the real count, not the page size');
    assert.ok(body.attention.overdue.total >= dashOverdue);
    assert.ok(body.attention.overdue.total > body.attention.overdue.items.length);
  });

  test('totals agree with the per-project numbers', async () => {
    const { body } = await s.api('GET', '/overview?limit=50');
    const sum = (k) => body.projects.reduce((a, p) => a + (p[k] || 0), 0);
    assert.equal(body.totals.tasks, sum('total'));
    assert.equal(body.totals.done, sum('done'));
    assert.equal(body.totals.open, sum('open'));
    assert.equal(body.totals.blocked, sum('blocked'));
    assert.equal(body.totals.overdue, sum('overdue'));
    assert.equal(body.totals.openRisks, sum('openRisks'));
  });

  test('every attention item carries enough context to link back', async () => {
    const { body } = await s.api('GET', '/overview?limit=50');
    for (const key of ['overdue', 'dueSoon', 'blocked', 'risks']) {
      for (const item of body.attention[key].items) {
        assert.ok(item.slug, `${key} item needs a slug`);
        assert.ok(item.project, `${key} item needs a project name`);
        assert.ok(item.id, `${key} item needs an id`);
      }
    }
  });

  // One bad document must not take the whole dashboard down.
  test('an unreadable project is flagged, not fatal', async () => {
    fs.writeFileSync(path.join(s.dir, 'data', 'projects', 'seed.json'), 'not json');
    const r = await s.api('GET', '/overview');
    assert.equal(r.status, 200);
    const seed = r.body.projects.find((p) => p.slug === 'seed');
    assert.equal(seed.unreadable, true);
    assert.ok(r.body.projects.some((p) => p.slug === 'dash' && !p.unreadable), 'the good project still reports');
  });
});

// The bundled UI is not exercised by a browser here, so these pin the exact
// response shapes public/app.js reads. Porting the UI to v1 changed envelopes
// (`{projects:[...]}` instead of a bare array) and made DELETE a 204 -- if any of
// these drift again, the browser breaks silently.
describe('UI contract (shapes public/app.js depends on)', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('loadProjects() reads .projects as an array', async () => {
    const r = await s.api('GET', '/projects');
    assert.ok(Array.isArray(r.body.projects));
    // renderProjectCards reads these per entry.
    for (const p of r.body.projects) {
      for (const k of ['slug', 'name', 'color', 'archived', 'total', 'done', 'openRisks']) {
        assert.ok(k in p, `project entry needs ${k}`);
      }
    }
  });

  test('refresh() gets a state object with every collection present', async () => {
    const st = (await s.api('GET', '/projects/seed/state')).body;
    assert.equal(typeof st.meta, 'object');
    for (const k of ['workstreams', 'milestones', 'tasks', 'risks']) {
      assert.ok(Array.isArray(st[k]), `state.${k} must be an array`);
    }
  });

  test('createProject() gets a slug back', async () => {
    const r = await s.api('POST', '/projects', { name: 'UI Created' });
    assert.equal(r.status, 201);
    assert.equal(typeof r.body.slug, 'string');
  });

  test('task and risk writes return the object the UI re-renders from', async () => {
    const t = await s.api('POST', '/projects/seed/tasks', { title: 'UI task' });
    assert.equal(typeof t.body.id, 'string');
    const patched = await s.api('PATCH', `/projects/seed/tasks/${t.body.id}`, { status: 'done' });
    assert.equal(patched.body.status, 'done');
    const rk = await s.api('POST', '/projects/seed/risks', { risk: 'UI risk' });
    assert.equal(typeof rk.body.id, 'string');
  });

  test('DELETE returns an empty 204, which the UI tolerates via a json() catch', async () => {
    const t = await s.api('POST', '/projects/seed/tasks', { title: 'to delete' });
    const d = await s.api('DELETE', `/projects/seed/tasks/${t.body.id}`);
    assert.equal(d.status, 204);
    assert.equal(d.text, '');
  });

  test('the error envelope exposes .error.message for alert()', async () => {
    const r = await s.api('POST', '/projects/seed/tasks', { title: '' });
    assert.equal(typeof r.body.error.message, 'string');
    assert.ok(r.body.error.message.length > 0);
    // app.js appends details as "field: message" pairs.
    for (const d of r.body.error.details || []) {
      assert.equal(typeof d.field, 'string');
      assert.equal(typeof d.message, 'string');
    }
  });
});

describe('bearer token auth', () => {
  let s;
  before(async () => { s = await startServer({ API_TOKEN: 'correct-horse-battery' }); });
  after(() => s.stop());

  test('meta advertises that auth is required', async () => {
    assert.equal((await s.api('GET', '/meta')).body.authRequired, true);
  });

  test('no credential is 401 with a WWW-Authenticate challenge', async () => {
    const r = await s.req('GET', '/api/v1/projects', undefined, { Authorization: '' });
    assert.equal(r.status, 401);
    assert.equal(r.body.error.code, 'unauthorized');
    assert.match(r.headers.get('www-authenticate'), /^Bearer/);
  });

  test('a wrong token is 403', async () => {
    const r = await s.req('GET', '/api/v1/projects', undefined, { Authorization: 'Bearer wrong-horse-battery' });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'forbidden');
  });

  test('a token of a different length is rejected without throwing', async () => {
    // timingSafeEqual throws on length mismatch, so the length check must come first.
    const r = await s.req('GET', '/api/v1/projects', undefined, { Authorization: 'Bearer short' });
    assert.equal(r.status, 403);
  });

  test('the correct token is accepted', async () => {
    assert.equal((await s.api('GET', '/projects')).status, 200);
  });

  test('healthz stays open so container probes need no credential', async () => {
    const r = await s.req('GET', '/healthz', undefined, { Authorization: '' });
    assert.equal(r.status, 200);
  });

  test('writes are protected too', async () => {
    const r = await s.req('POST', '/api/v1/projects/seed/tasks',
      { title: 'unauthorized write' }, { Authorization: '' });
    assert.equal(r.status, 401);
  });
});

describe('CORS', () => {
  let s;
  before(async () => { s = await startServer({ CORS_ORIGIN: 'https://example.test' }); });
  after(() => s.stop());

  test('preflight is answered and the origin echoed', async () => {
    const r = await s.req('OPTIONS', '/api/v1/projects');
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-origin'), 'https://example.test');
    assert.match(r.headers.get('access-control-allow-headers'), /If-Match/);
    assert.match(r.headers.get('access-control-expose-headers'), /ETag/);
  });

  test('CORS is off by default', async () => {
    const plain = await startServer();
    try {
      const r = await plain.api('GET', '/projects');
      assert.equal(r.headers.get('access-control-allow-origin'), null);
    } finally {
      plain.stop();
    }
  });
});

describe('appearance settings', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  // ---------------------------------------------------------------------------
  // Appearance settings
  // ---------------------------------------------------------------------------

  test('settings: default to the stock accent and no marking', async () => {
    const { status, body } = await s.api('GET', '/settings');
    assert.equal(status, 200);
    assert.equal(body.settings.accent, '#2f6feb');
    assert.equal(body.settings.classification.enabled, false);
    assert.equal(body.resolved.accent, '#2f6feb');
    assert.equal(body.scope, 'instance');
    assert.ok(body.levels.some((l) => l.id === 'top-secret'));
    // The banner text is always the written label, never colour alone.
    assert.equal(body.resolved.classification.banner, 'UNCLASSIFIED');
  });

  test('settings: every level ships a foreground that is actually readable', async () => {
    const { body } = await s.api('GET', '/settings');
    const lum = (hex) => {
      const ch = [1, 3, 5].map((i) => {
        const v = parseInt(hex.slice(i, i + 2), 16) / 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    };
    for (const l of body.levels) {
      const [a, b] = [lum(l.color), lum(l.text)].sort((x, y) => y - x);
      const ratio = (a + 0.05) / (b + 0.05);
      assert.ok(ratio >= 4.5, `${l.id}: ${l.text} on ${l.color} is only ${ratio.toFixed(2)}:1`);
    }
  });

  test('settings: accent round-trips, and "" resets it', async () => {
    let r = await s.api('PATCH', '/settings', { accent: '#7511E2' });
    assert.equal(r.status, 200);
    assert.equal(r.body.settings.accent, '#7511e2');   // normalised to lower case
    assert.equal((await s.api('GET', '/settings')).body.settings.accent, '#7511e2');
    r = await s.api('PATCH', '/settings', { accent: '' });
    assert.equal(r.body.settings.accent, '#2f6feb');
  });

  test('settings: a bad accent is refused and changes nothing', async () => {
    const r = await s.api('PATCH', '/settings', { accent: 'rebeccapurple' });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.details[0].field, 'accent');
    assert.equal((await s.api('GET', '/settings')).body.settings.accent, '#2f6feb');
  });

  test('settings: a caveat is upper-cased and joined to the label with //', async () => {
    const r = await s.api('PATCH', '/settings', {
      classification: { enabled: true, level: 'secret', caveat: 'noforn' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.settings.classification.caveat, 'NOFORN');
    assert.equal(r.body.resolved.classification.banner, 'SECRET//NOFORN');
    assert.equal(r.body.resolved.classification.color, '#c8102e');
  });

  test('settings: patching one field leaves the others alone', async () => {
    const r = await s.api('PATCH', '/settings', { classification: { level: 'cui' } });
    assert.equal(r.body.settings.classification.enabled, true);   // still on
    assert.equal(r.body.settings.classification.caveat, 'NOFORN'); // still set
    assert.equal(r.body.resolved.classification.banner, 'CUI//NOFORN');
  });

  test('settings: an unknown level is refused, and names the ones that exist', async () => {
    const r = await s.api('PATCH', '/settings', { classification: { level: 'burn-before-reading' } });
    assert.equal(r.status, 422);
    assert.match(r.body.error.details[0].message, /top-secret/);
  });

  test('settings: a caveat cannot smuggle markup or newlines into the banner', async () => {
    for (const caveat of ['<script>x</script>', 'LINE1\nLINE2']) {
      const r = await s.api('PATCH', '/settings', { classification: { caveat } });
      assert.equal(r.status, 422, JSON.stringify(caveat));
    }
  });

  test('settings: clearing the caveat leaves the bare label', async () => {
    const r = await s.api('PATCH', '/settings', {
      classification: { enabled: false, level: 'unclassified', caveat: '' },
    });
    assert.equal(r.body.resolved.classification.banner, 'UNCLASSIFIED');
    assert.equal(r.body.settings.classification.enabled, false);
  });
});
