'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const sync = require('../lib/offline-sync');

describe('offline-sync reference protocol', () => {
  it('creates empty project documents with Sorties-shaped meta.seq', () => {
    const doc = sync.emptyProjectDoc('Alpha');
    assert.equal(doc.meta.title, 'Alpha');
    assert.deepEqual(doc.meta.seq, {
      task: 0, risk: 0, workstream: 0, milestone: 0, subtask: 0,
    });
    assert.deepEqual(doc.tasks, []);
  });

  it('applies local create/patch/delete with temp ids', () => {
    let doc = sync.emptyProjectDoc('Ready Room');
    const created = sync.applyLocalMutation(doc, {
      op: 'create',
      collection: 'tasks',
      tempId: 'local:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      body: { title: 'Pack kit', status: 'todo', priority: 'high' },
    });
    doc = created.doc;
    assert.equal(doc.tasks.length, 1);
    assert.equal(doc.tasks[0].id, 'local:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    assert.ok(sync.isTempId(doc.tasks[0].id));

    const patched = sync.applyLocalMutation(doc, {
      op: 'patch',
      collection: 'tasks',
      id: doc.tasks[0].id,
      body: { status: 'in_progress' },
    });
    doc = patched.doc;
    assert.equal(doc.tasks[0].status, 'in_progress');

    const deleted = sync.applyLocalMutation(doc, {
      op: 'delete',
      collection: 'tasks',
      id: doc.tasks[0].id,
    });
    assert.equal(deleted.doc.tasks.length, 0);
  });

  it('preserves pending local creates when merging a remote pull', () => {
    const local = sync.emptyProjectDoc('Ops');
    local.tasks.push({
      id: 'local:11111111-2222-4333-8444-555555555555',
      title: 'Offline objective',
      status: 'todo',
      priority: 'medium',
    });
    local.tasks.push({
      id: 'T1',
      title: 'Known',
      status: 'todo',
      priority: 'low',
      notes: 'local notes',
    });

    const remote = sync.emptyProjectDoc('Ops');
    remote.meta.updatedAt = '2026-08-11T12:00:00.000Z';
    remote.tasks.push({
      id: 'T1',
      title: 'Known',
      status: 'done',
      priority: 'low',
      notes: 'server notes',
    });
    remote.tasks.push({
      id: 'T2',
      title: 'From server',
      status: 'todo',
      priority: 'medium',
    });

    const pending = [
      {
        op: 'create',
        collection: 'tasks',
        tempId: 'local:11111111-2222-4333-8444-555555555555',
        body: { title: 'Offline objective' },
      },
      {
        op: 'patch',
        collection: 'tasks',
        id: 'T1',
        body: { notes: 'local notes' },
      },
    ];

    const merged = sync.mergePulledState(local, remote, pending);
    const ids = merged.tasks.map((t) => t.id).sort();
    assert.deepEqual(ids, [
      'T1',
      'T2',
      'local:11111111-2222-4333-8444-555555555555',
    ]);
    const t1 = merged.tasks.find((t) => t.id === 'T1');
    assert.equal(t1.status, 'done'); // remote wins for non-pending fields
    assert.equal(t1.notes, 'local notes'); // pending patch field preserved
  });

  it('remaps temp ids after server create', () => {
    let doc = sync.emptyProjectDoc('Bridge');
    doc.tasks.push({
      id: 'local:abcdabcd-abcd-4bcd-8bcd-abcdabcdabcd',
      title: 'Bridge objective',
      workstream: 'local:ws000000-0000-4000-8000-000000000001',
      status: 'todo',
      priority: 'medium',
    });
    doc.workstreams.push({
      id: 'local:ws000000-0000-4000-8000-000000000001',
      name: 'Track A',
      owner: '',
      purpose: '',
      status: 'active',
    });

    let pending = [
      {
        op: 'patch',
        collection: 'tasks',
        id: 'local:abcdabcd-abcd-4bcd-8bcd-abcdabcdabcd',
        body: { status: 'blocked' },
      },
    ];

    const remappedWs = sync.remapTempId(
      doc,
      pending,
      'local:ws000000-0000-4000-8000-000000000001',
      'WS1',
    );
    doc = remappedWs.doc;
    pending = remappedWs.pending;
    assert.equal(doc.workstreams[0].id, 'WS1');
    assert.equal(doc.tasks[0].workstream, 'WS1');

    const remappedTask = sync.remapTempId(
      doc,
      pending,
      'local:abcdabcd-abcd-4bcd-8bcd-abcdabcdabcd',
      'T9',
    );
    assert.equal(remappedTask.doc.tasks[0].id, 'T9');
    assert.equal(remappedTask.pending[0].id, 'T9');
  });

  it('retries clean 412s and conflicts on overlapping fields', () => {
    const mutation = {
      op: 'patch',
      collection: 'tasks',
      id: 'T1',
      body: { status: 'done', notes: 'finished offline' },
      baseSnapshot: { status: 'todo', notes: 'old' },
      baseEtag: '"aaa"',
    };
    const localItem = { id: 'T1', status: 'done', notes: 'finished offline', priority: 'medium' };

    const cleanRemote = { id: 'T1', status: 'todo', notes: 'old', priority: 'high' };
    const clean = sync.resolvePreconditionFailure(mutation, localItem, cleanRemote, '"bbb"');
    assert.equal(clean.action, 'retry');
    assert.equal(clean.mutation.baseEtag, '"bbb"');

    const conflictRemote = { id: 'T1', status: 'cancelled', notes: 'server edit', priority: 'high' };
    const conflict = sync.resolvePreconditionFailure(
      mutation,
      localItem,
      conflictRemote,
      '"ccc"',
    );
    assert.equal(conflict.action, 'conflict');
    assert.ok(conflict.conflict.fields.includes('status'));
    assert.ok(conflict.conflict.fields.includes('notes'));
  });

  it('plans REST requests matching /api/v1 project collections', () => {
    const createPlan = sync.planMutationRequest(
      'https://sorties.example',
      'alpha',
      {
        op: 'create',
        collection: 'tasks',
        tempId: 'local:1',
        body: { id: 'local:1', title: 'Ship', status: 'todo' },
        baseEtag: '"etag1"',
      },
    );
    assert.equal(createPlan.method, 'POST');
    assert.equal(createPlan.url, 'https://sorties.example/api/v1/projects/alpha/tasks');
    assert.equal(createPlan.headers['If-Match'], '"etag1"');
    assert.equal(createPlan.body.id, undefined);
    assert.equal(createPlan.body.title, 'Ship');

    const patchPlan = sync.planMutationRequest(
      'http://localhost:4173',
      'ready-room',
      { op: 'patch', collection: 'risks', id: 'R2', body: { status: 'closed' } },
      '"e2"',
    );
    assert.equal(patchPlan.method, 'PATCH');
    assert.equal(
      patchPlan.url,
      'http://localhost:4173/api/v1/projects/ready-room/risks/R2',
    );

    const deletePlan = sync.planMutationRequest(
      'http://localhost:4173/',
      'ops',
      { op: 'delete', collection: 'milestones', id: 'M1' },
    );
    assert.equal(deletePlan.method, 'DELETE');
    assert.equal(
      deletePlan.url,
      'http://localhost:4173/api/v1/projects/ops/milestones/M1',
    );
  });
});
