'use strict';

/**
 * Reference offline-sync protocol for the Sorties macOS client.
 *
 * The Swift SyncEngine mirrors these rules. Node tests pin the contract so
 * CI can validate sync behaviour without a macOS/Xcode toolchain.
 *
 * Modes:
 *   - standalone: local store is source of truth; no server.
 *   - connected:  local store is offline-first cache; mutation queue
 *                 drains when reachable; project documents sync via ETag.
 */

const TEMP_ID_RE = /^local:[A-Za-z0-9_-]+$/;

function isTempId(id) {
  return typeof id === 'string' && TEMP_ID_RE.test(id);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Apply a queued mutation onto a local project document immediately.
 * Mutations use the same shapes as the HTTP API (partial PATCH bodies).
 */
function applyLocalMutation(doc, mutation) {
  const next = clone(doc);
  const { op, collection, id, body } = mutation;

  if (op === 'create') {
    const item = Object.assign({}, body);
    if (!item.id) item.id = mutation.tempId || ('local:' + randomId());
    ensureCollection(next, collection).push(item);
    bumpMeta(next);
    return { doc: next, item };
  }

  if (op === 'patch') {
    const list = ensureCollection(next, collection);
    const idx = list.findIndex((row) => row.id === id);
    if (idx < 0) {
      const err = new Error('not_found');
      err.code = 'not_found';
      throw err;
    }
    list[idx] = Object.assign({}, list[idx], body, { id: list[idx].id });
    bumpMeta(next);
    return { doc: next, item: list[idx] };
  }

  if (op === 'delete') {
    const list = ensureCollection(next, collection);
    const idx = list.findIndex((row) => row.id === id);
    if (idx < 0) {
      const err = new Error('not_found');
      err.code = 'not_found';
      throw err;
    }
    const [removed] = list.splice(idx, 1);
    bumpMeta(next);
    return { doc: next, item: removed };
  }

  const err = new Error('unknown_op');
  err.code = 'unknown_op';
  throw err;
}

/**
 * Merge a remote project document into the local cache after a successful
 * pull. Pending local-only (temp-id) creates are preserved; fields that have
 * pending patches are kept local until the queue drains.
 */
function mergePulledState(localDoc, remoteDoc, pendingForSlug) {
  const pending = Array.isArray(pendingForSlug) ? pendingForSlug : [];
  const protectedIds = new Set();
  const protectedFields = new Map(); // id -> Set(field)

  for (const m of pending) {
    if (m.op === 'create' && m.tempId) protectedIds.add(m.tempId);
    if (m.op === 'patch' && m.id) {
      if (!protectedFields.has(m.id)) protectedFields.set(m.id, new Set());
      Object.keys(m.body || {}).forEach((k) => protectedFields.get(m.id).add(k));
    }
    if (m.op === 'delete' && m.id) protectedIds.add(m.id);
  }

  const merged = clone(remoteDoc);
  const collections = ['tasks', 'risks', 'workstreams', 'milestones', 'tags'];

  for (const key of collections) {
    const localList = Array.isArray(localDoc[key]) ? localDoc[key] : [];
    const remoteList = Array.isArray(merged[key]) ? merged[key] : [];
    const byId = new Map(remoteList.map((row) => [row.id, clone(row)]));

    for (const local of localList) {
      if (isTempId(local.id) && protectedIds.has(local.id)) {
        byId.set(local.id, clone(local));
        continue;
      }
      if (protectedIds.has(local.id) && pending.some((m) => m.op === 'delete' && m.id === local.id)) {
        byId.delete(local.id);
        continue;
      }
      if (protectedFields.has(local.id) && byId.has(local.id)) {
        const fields = protectedFields.get(local.id);
        const row = byId.get(local.id);
        for (const field of fields) {
          if (Object.prototype.hasOwnProperty.call(local, field)) {
            row[field] = clone(local[field]);
          }
        }
      }
    }

    merged[key] = Array.from(byId.values());
  }

  if (!merged.meta) merged.meta = {};
  merged.meta.updatedAt = remoteDoc.meta && remoteDoc.meta.updatedAt
    ? remoteDoc.meta.updatedAt
    : (localDoc.meta && localDoc.meta.updatedAt) || new Date().toISOString();
  if (remoteDoc.meta && remoteDoc.meta.seq) merged.meta.seq = clone(remoteDoc.meta.seq);

  return merged;
}

/**
 * Remap a temporary local id to a server-assigned id across a document and
 * the pending mutation queue (e.g. after POST /tasks returns { id: "T12" }).
 */
function remapTempId(doc, pending, tempId, serverId) {
  if (!isTempId(tempId) || !serverId) {
    return { doc, pending };
  }
  const nextDoc = clone(doc);
  const collections = ['tasks', 'risks', 'workstreams', 'milestones'];
  for (const key of collections) {
    const list = ensureCollection(nextDoc, key);
    for (const row of list) {
      if (row.id === tempId) row.id = serverId;
      if (row.workstream === tempId) row.workstream = serverId;
      if (row.milestone === tempId) row.milestone = serverId;
      if (Array.isArray(row.subtasks)) {
        for (const st of row.subtasks) {
          if (st.id === tempId) st.id = serverId;
        }
      }
    }
  }

  const nextPending = pending.map((m) => {
    const copy = clone(m);
    if (copy.tempId === tempId) {
      delete copy.tempId;
      copy.id = serverId;
      if (copy.op === 'create') copy.op = 'patch'; // already created remotely
    }
    if (copy.id === tempId) copy.id = serverId;
    if (copy.body) {
      if (copy.body.workstream === tempId) copy.body.workstream = serverId;
      if (copy.body.milestone === tempId) copy.body.milestone = serverId;
    }
    return copy;
  }).filter((m) => !(m.op === 'patch' && m._dropAfterCreate));

  return { doc: nextDoc, pending: nextPending };
}

/**
 * Decide how to handle a 412 precondition failure for a queued mutation.
 * Returns either { action: 'retry', mutation } with refreshed base etag,
 * { action: 'rebase', mutation } after merging non-overlapping fields, or
 * { action: 'conflict', conflict }.
 */
function resolvePreconditionFailure(mutation, localItem, remoteItem, freshEtag) {
  if (!remoteItem) {
    return {
      action: 'conflict',
      conflict: {
        reason: 'remote_missing',
        mutation,
        localItem,
        remoteItem: null,
      },
    };
  }

  const body = mutation.body || {};
  const base = mutation.baseSnapshot || {};
  const overlapping = [];
  for (const key of Object.keys(body)) {
    const intended = body[key];
    const remoteVal = remoteItem[key];
    const baseVal = base[key];
    // Remote already matches our intent — no conflict.
    if (JSON.stringify(remoteVal) === JSON.stringify(intended)) continue;
    // Remote still at our baseline — safe to retry the patch.
    if (JSON.stringify(remoteVal) === JSON.stringify(baseVal)) continue;
    // Remote moved to a third value while we also edited this field.
    overlapping.push(key);
  }

  const uniqueOverlap = Array.from(new Set(overlapping));
  if (uniqueOverlap.length === 0) {
    return {
      action: 'retry',
      mutation: Object.assign({}, mutation, { baseEtag: freshEtag }),
    };
  }

  // Field-level rebase: keep non-overlapping patch fields, surface the rest.
  const safeBody = {};
  const conflictBody = {};
  for (const key of Object.keys(body)) {
    if (uniqueOverlap.includes(key)) conflictBody[key] = body[key];
    else safeBody[key] = body[key];
  }

  if (Object.keys(safeBody).length && !Object.keys(conflictBody).length) {
    return {
      action: 'rebase',
      mutation: Object.assign({}, mutation, { body: safeBody, baseEtag: freshEtag }),
    };
  }

  return {
    action: 'conflict',
    conflict: {
      reason: 'field_overlap',
      fields: uniqueOverlap,
      mutation,
      localItem,
      remoteItem,
      safeBody,
    },
  };
}

/**
 * Build HTTP request plan for draining one queued mutation against /api/v1.
 */
function planMutationRequest(baseUrl, slug, mutation, etag) {
  const root = String(baseUrl || '').replace(/\/$/, '');
  const api = root + '/api/v1';
  const collection = mutation.collection;
  const headers = { 'Content-Type': 'application/json' };
  if (etag || mutation.baseEtag) {
    headers['If-Match'] = etag || mutation.baseEtag;
  }

  if (mutation.op === 'create') {
    const body = clone(mutation.body || {});
    delete body.id; // server-owned ids
    return {
      method: 'POST',
      url: api + '/projects/' + encodeURIComponent(slug) + '/' + collection,
      headers,
      body,
    };
  }

  if (mutation.op === 'patch') {
    return {
      method: 'PATCH',
      url: api + '/projects/' + encodeURIComponent(slug) + '/' + collection + '/' +
        encodeURIComponent(mutation.id),
      headers,
      body: mutation.body || {},
    };
  }

  if (mutation.op === 'delete') {
    return {
      method: 'DELETE',
      url: api + '/projects/' + encodeURIComponent(slug) + '/' + collection + '/' +
        encodeURIComponent(mutation.id),
      headers,
      body: null,
    };
  }

  const err = new Error('unknown_op');
  err.code = 'unknown_op';
  throw err;
}

function emptyProjectDoc(title) {
  return {
    meta: {
      title: title || 'Untitled Sortie',
      subtitle: '',
      environment: '',
      updatedAt: new Date().toISOString(),
      seq: { task: 0, risk: 0, workstream: 0, milestone: 0, subtask: 0 },
    },
    tags: [],
    workstreams: [],
    milestones: [],
    tasks: [],
    risks: [],
  };
}

function ensureCollection(doc, key) {
  if (!Array.isArray(doc[key])) doc[key] = [];
  return doc[key];
}

function bumpMeta(doc) {
  if (!doc.meta) doc.meta = {};
  doc.meta.updatedAt = new Date().toISOString();
}

function randomId() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

module.exports = {
  isTempId,
  applyLocalMutation,
  mergePulledState,
  remapTempId,
  resolvePreconditionFailure,
  planMutationRequest,
  emptyProjectDoc,
};
