'use strict';

// Zero-dependency multi-project tracker server. Node built-ins only.
// Requires Node >= 22.5 for node:sqlite (auth / ACL store).
//
// Data layout (see README):
//   data/tracker.db            users, sessions, OIDC links, project memberships
//   data/registry.json         list of projects
//   data/projects/<slug>.json  per-project document (the unit of atomicity)
//   exports/<slug>/*           derived Markdown/CSV, rewritten on every save
//
// The HTTP API is versioned at /api/v1 and documented in docs/api.md +
// openapi.yaml. The unversioned /api/* surface that shipped before v1 is gone;
// requests to it get a 404 that names the replacement.
//
// Concurrency model. A project document is read-modify-written as a whole, so
// every mutation runs inside a per-slug async lock (withProject) that reads the
// document *fresh inside the lock*. Without that, two concurrent PATCHes both
// read the same base state and the second silently discards the first's change.
// The registry has its own lock for the same reason. All writes are
// tmp-file + rename, so readers outside the lock never observe a partial file
// and don't need to take one.

const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const storage = require('./lib/storage');

const { openDb, closeDb } = require('./lib/db');
const auth = require('./lib/auth');
const access = require('./lib/access');
const { createAuthLayer } = require('./lib/auth-routes');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
// Overridable so the test suite can point at a scratch directory instead of the
// working tree. The defaults are unchanged, so the container's /app/data and
// /app/exports mounts keep working with no configuration.
const DATA_DIR = storage.DATA_DIR;
const PROJECTS_DIR = storage.PROJECTS_DIR;
const EXPORTS_DIR = storage.EXPORTS_DIR;
const LEGACY_DATA_FILE = path.join(DATA_DIR, 'project.json'); // pre-multi-project, read once
const OPENAPI_FILE = path.join(ROOT, 'openapi.yaml');

const PORT = process.env.PORT ? Number(process.env.PORT) : 4173;
const HOST = process.env.HOST || '0.0.0.0';

// Unset => open, exactly as the app behaved before auth existed. Set => every
// /api/** request needs `Authorization: Bearer <token>`. /healthz stays open so
// a container probe never needs the credential.
// Multi-user mode (SQLite users / AUTH_REQUIRED=1) also requires a bearer
// session or the legacy API_TOKEN; see lib/auth-routes.js.
const API_TOKEN = process.env.API_TOKEN || '';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '';
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 1024 * 1024);
const LOG_REQUESTS = process.env.LOG_REQUESTS !== '0';

const API_BASE = '/api/v1';
const VERSION = require('./package.json').version;

const STATUSES = ['todo', 'in_progress', 'blocked', 'done', 'cancelled'];
const PRIORITIES = ['low', 'medium', 'high'];
const RISK_IMPACTS = ['low', 'medium', 'high'];
const RISK_STATUSES = ['open', 'mitigating', 'closed'];
// A workstream or milestone is a container of work; it is done or it is not.
const GROUP_STATUSES = ['active', 'complete'];
const DEFAULT_COLOR = '#7511e2';
// Tags are a closed vocabulary. A task may only use a tag registered either
// globally (data/tags.json, shared by every project) or in its own project
// document. Free text is what produced 44 distinct tags across 67 tasks, 18 of
// them used exactly once.
// Assignees come from a registry rather than free text. The field is routinely
// plural ("Austen + SOSi"), and free text let the same pair be stored two ways
// -- "Austen + SOSi" and "SOSi + Austen" both existed. Storage stays a STRING so
// exports, CSV and every existing client are untouched; it is just always the
// canonical sorted join of registered people.
const OWNER_SEP = ' + ';
const MAX_PERSON_NAME = 60;
const PERSON_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;

const MAX_TAGS_PER_TASK = 4;
const MAX_TAG_NAME = 40;
// Colons are allowed so tags can be namespaced: vendor:rapidfort,
// partner:sosi. A vendor is not an assignee -- it is something you filter by --
// and a namespace keeps that dimension separable from ordinary tags.
const TAG_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 :_-]*$/;

const MAX_SUBTASKS = 500;
// A subtask is a one-line title plus optional detail. The title cap is set
// above the longest that already exists (231 chars at the time of writing) so
// no stored subtask becomes unsaveable -- a lower cap would make an unrelated
// edit to its parent task fail validation. Anything longer belongs in `notes`.
const MAX_SUBTASK_TEXT = 500;
const MAX_SUBTASK_NOTES = 2000;

// Slugs are filesystem paths, so the format is enforced everywhere a slug is
// accepted. This is the fix for the pre-v1 `cloneFrom` hole, where an arbitrary
// caller-supplied string was joined onto a path and read off disk.
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/**
 * Classification banner levels.
 *
 * There is no universally mandated hex value for a classification marking --
 * these are the colours in common use, not an authority. That is also why the
 * banner always renders the written label: the words are the marking, the
 * colour is only a fast visual cue. The list is closed for the same reason a
 * free-text banner would be worse than useless: a marking nobody else
 * recognises is not a marking.
 *
 * `text` is the foreground to use on that background. It is stored rather than
 * derived in CSS because the answer is not uniform -- white fails badly on the
 * TOP SECRET orange (2.3:1) where black clears 9:1, while every other level
 * needs white. Shipping it as data keeps the readable choice with the colour.
 */
const CLASSIFICATION_LEVELS = [
  { id: 'unclassified', label: 'UNCLASSIFIED', color: '#008000', text: '#ffffff' },
  { id: 'cui',          label: 'CUI',          color: '#6f2c91', text: '#ffffff' },
  { id: 'confidential', label: 'CONFIDENTIAL', color: '#005ea8', text: '#ffffff' },
  { id: 'secret',       label: 'SECRET',       color: '#c8102e', text: '#ffffff' },
  { id: 'top-secret',   label: 'TOP SECRET',   color: '#ff8c00', text: '#000000' },
];
const DEFAULT_ACCENT = '#2f6feb';
const MAX_CAVEAT = 60;
// Caveats are marking syntax, not prose: SCI controls, dissemination controls,
// releasability. Letters, digits and the separators those use.
const CAVEAT_RE = /^[A-Z0-9][A-Z0-9 /,()._-]*$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.yaml': 'application/yaml; charset=utf-8',
  // PWA. The manifest MUST be application/manifest+json -- served as
  // octet-stream, Safari and Chrome both ignore it and the app is not
  // installable. PNG is needed for the icons (iOS will not take an SVG for
  // apple-touch-icon).
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const STATUS_LABEL = {
  todo: 'To do',
  in_progress: 'In progress',
  blocked: 'Blocked',
  done: 'Done',
  cancelled: 'Cancelled',
};

// ---------------------------------------------------------------------------
// Errors
//
// Every failure leaves the API as { error: { code, message, details? } } with a
// matching HTTP status. `code` is the stable, machine-readable part; `message`
// is for humans and may be reworded. Pre-v1 responses were a bare
// { error: "string" } and the top-level catch flattened everything -- including
// genuine server faults -- to HTTP 400.
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const badRequest = (code, msg, details) => new ApiError(400, code, msg, details);
const notFound = (msg) => new ApiError(404, 'not_found', msg);
const validationFailed = (details) =>
  new ApiError(422, 'validation_failed', 'request body failed validation', details);

// ---------------------------------------------------------------------------
// Small string/formatting helpers
// ---------------------------------------------------------------------------

// Escape a value for a Markdown table cell.
function mdCell(v) {
  return String(v == null ? '' : v)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

// Escape a value for a CSV field.
function csvCell(v) {
  const s = String(v == null ? '' : v);
  return '"' + s.replace(/"/g, '""') + '"';
}

function tagsLabel(tags) {
  return Array.isArray(tags) ? tags.join(', ') : '';
}

function subtasksLabel(subtasks) {
  if (!Array.isArray(subtasks) || !subtasks.length) return '';
  const done = subtasks.filter((s) => s && s.done).length;
  return done + '/' + subtasks.length;
}

// Turn a project name into a filesystem/URL-safe slug.
function slugify(name) {
  const s = String(name || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'project';
}

// Normalize a tags input into a de-duplicated array of trimmed strings.
function sanitizeTags(input) {
  if (input == null) return [];
  const arr = Array.isArray(input) ? input : String(input).split(',');
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const t = String(raw == null ? '' : raw).trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Validation
//
// Collects every problem instead of failing on the first, so a client gets one
// response listing all bad fields.
// ---------------------------------------------------------------------------

class FieldErrors {
  constructor() {
    this.list = [];
  }
  add(field, message) {
    this.list.push({ field, message });
    return this;
  }
  get ok() {
    return this.list.length === 0;
  }
  throwIfAny() {
    if (!this.ok) throw validationFailed(this.list);
  }
}

function optionalString(errs, obj, field, { max = 10000 } = {}) {
  if (obj[field] == null) return undefined;
  if (typeof obj[field] !== 'string') {
    errs.add(field, 'must be a string');
    return undefined;
  }
  const v = obj[field].trim();
  if (v.length > max) errs.add(field, 'must be at most ' + max + ' characters');
  return v;
}

function optionalEnum(errs, obj, field, allowed) {
  if (obj[field] == null) return undefined;
  const v = String(obj[field]);
  if (!allowed.includes(v)) errs.add(field, 'must be one of: ' + allowed.join(', '));
  return v;
}

function optionalDate(errs, obj, field) {
  if (obj[field] == null) return undefined;
  const v = String(obj[field]).trim();
  if (v === '') return '';
  if (!DATE_RE.test(v)) {
    errs.add(field, 'must be an ISO date (YYYY-MM-DD)');
    return undefined;
  }
  const d = new Date(v + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    errs.add(field, 'is not a real calendar date');
    return undefined;
  }
  return v;
}

// Normalize a subtasks input into an array of { id, text, done }.
function sanitizeSubtasks(errs, input, data) {
  if (input == null) return undefined;
  if (!Array.isArray(input)) {
    errs.add('subtasks', 'must be an array');
    return undefined;
  }
  if (input.length > MAX_SUBTASKS) {
    errs.add('subtasks', 'must contain at most ' + MAX_SUBTASKS + ' entries');
    return undefined;
  }
  const out = [];
  const used = new Set();
  input.forEach((raw, i) => {
    if (!raw || typeof raw !== 'object') {
      errs.add('subtasks[' + i + ']', 'must be an object');
      return;
    }
    // The title is a single line by definition: collapse any whitespace run,
    // including newlines, rather than rejecting it. Pasting a wrapped line
    // should give a tidy title, not a validation error.
    const text = String(raw.text == null ? '' : raw.text).replace(/\s+/g, ' ').trim();
    if (!text) {
      errs.add('subtasks[' + i + '].text', 'is required');
      return;
    }
    if (text.length > MAX_SUBTASK_TEXT) {
      errs.add('subtasks[' + i + '].text',
        'must be at most ' + MAX_SUBTASK_TEXT + ' characters; put longer detail in notes');
      return;
    }
    if (raw.notes != null && typeof raw.notes !== 'string') {
      errs.add('subtasks[' + i + '].notes', 'must be a string');
      return;
    }
    const notes = String(raw.notes == null ? '' : raw.notes).trim();
    if (notes.length > MAX_SUBTASK_NOTES) {
      errs.add('subtasks[' + i + '].notes', 'must be at most ' + MAX_SUBTASK_NOTES + ' characters');
      return;
    }
    let id = raw.id ? String(raw.id) : allocateId(data, 'subtask');
    while (used.has(id)) id = allocateId(data, 'subtask');
    used.add(id);
    // Omit empty notes so subtasks that have none stay exactly as they were.
    const st = { id, text, done: !!raw.done };
    if (notes) st.notes = notes;
    out.push(st);
  });
  return out;
}

// Build the full task record from a partial patch merged over `existing`.
// Passing existing=null means "create".
async function buildTask(input, existing, data) {
  const errs = new FieldErrors();
  const base = existing || {
    status: 'todo',
    priority: 'medium',
    owner: '',
    notes: '',
    tags: [],
    subtasks: [],
    workstream: '',
    milestone: '',
    due: '',
  };
  const t = Object.assign({}, base);

  if (existing == null && input.title == null) errs.add('title', 'is required');
  const title = optionalString(errs, input, 'title', { max: 500 });
  if (title !== undefined) {
    if (title === '') errs.add('title', 'must not be empty');
    else t.title = title;
  }

  const notes = optionalString(errs, input, 'notes', { max: 20000 });
  if (notes !== undefined) t.notes = notes;

  if (input.owner != null) {
    const raw = optionalString(errs, input, 'owner', { max: 200 });
    if (raw !== undefined) {
      const c = await canonicalOwner(raw);
      if (c.unknown) {
        const roster = (await loadPeople()).map((p) => p.name);
        errs.add('owner', 'unknown assignee' + (c.unknown.length > 1 ? 's' : '') + ': ' +
          c.unknown.map((x) => '"' + x + '"').join(', ') +
          '. Known: ' + (roster.join(', ') || '(none registered)') +
          '. Register one via POST /api/v1/people, or use "" for unassigned.');
      } else {
        t.owner = c.value;
      }
    }
  }

  const status = optionalEnum(errs, input, 'status', STATUSES);
  if (status !== undefined) t.status = status;
  const priority = optionalEnum(errs, input, 'priority', PRIORITIES);
  if (priority !== undefined) t.priority = priority;

  const due = optionalDate(errs, input, 'due');
  if (due !== undefined) t.due = due;

  // Referential integrity: a task may only point at a workstream/milestone that
  // exists in this project. Pre-v1 accepted any string, so exports silently
  // rendered dangling references.
  for (const [field, coll, label] of [
    ['workstream', data.workstreams, 'workstream'],
    ['milestone', data.milestones, 'milestone'],
  ]) {
    if (input[field] == null) continue;
    const v = String(input[field]).trim();
    if (v === '') {
      t[field] = '';
      continue;
    }
    if (!coll.some((x) => x.id === v)) errs.add(field, 'no such ' + label + ' in this project: ' + v);
    else t[field] = v;
  }

  if (input.tags != null) {
    const tags = sanitizeTags(input.tags);
    if (tags.length > MAX_TAGS_PER_TASK) {
      errs.add('tags', 'a task may carry at most ' + MAX_TAGS_PER_TASK + ' tags (got ' + tags.length + ')');
    }
    // Closed vocabulary. An unknown tag is almost always a typo or a
    // near-duplicate of one that exists, so say which one it probably is.
    const vocab = await vocabularyFor(data);
    for (const tag of tags) {
      if (vocab.has(tagKey(tag))) continue;
      const hint = suggestTag(tag, vocab);
      errs.add('tags', 'unknown tag "' + tag + '"' +
        (hint ? '; did you mean "' + hint + '"?' : '') +
        ' — register it first via POST /api/v1/tags (global) or ' +
        'POST /api/v1/projects/<slug>/tags (this project)');
    }
    t.tags = tags;
  }
  const subtasks = sanitizeSubtasks(errs, input.subtasks, data);
  if (subtasks !== undefined) t.subtasks = subtasks;

  // A cancelled task must carry a reason; moving back to an active status drops
  // it so a stale reason can't linger on a live task.
  if (t.status === 'cancelled') {
    const merged = input.cancelledReason != null ? input.cancelledReason : t.cancelledReason;
    const reason = String(merged == null ? '' : merged).trim();
    if (!reason) errs.add('cancelledReason', 'is required when status is "cancelled"');
    else t.cancelledReason = reason;
  } else {
    delete t.cancelledReason;
  }

  errs.throwIfAny();
  t.tags = Array.isArray(t.tags) ? t.tags : [];
  t.subtasks = Array.isArray(t.subtasks) ? t.subtasks : [];
  return t;
}

function buildRisk(input, existing) {
  const errs = new FieldErrors();
  const t = Object.assign({}, existing || { impact: 'medium', status: 'open', mitigation: '' });

  if (existing == null && input.risk == null) errs.add('risk', 'is required');
  const risk = optionalString(errs, input, 'risk', { max: 1000 });
  if (risk !== undefined) {
    if (risk === '') errs.add('risk', 'must not be empty');
    else t.risk = risk;
  }
  const mitigation = optionalString(errs, input, 'mitigation', { max: 20000 });
  if (mitigation !== undefined) t.mitigation = mitigation;

  const impact = optionalEnum(errs, input, 'impact', RISK_IMPACTS);
  if (impact !== undefined) t.impact = impact;
  const status = optionalEnum(errs, input, 'status', RISK_STATUSES);
  if (status !== undefined) t.status = status;

  errs.throwIfAny();
  return t;
}

function buildWorkstream(input, existing) {
  const errs = new FieldErrors();
  const t = Object.assign({}, existing || { owner: '', purpose: '', status: 'active' });
  const status = optionalEnum(errs, input, 'status', GROUP_STATUSES);
  if (status !== undefined) t.status = status;
  if (existing == null && input.name == null) errs.add('name', 'is required');
  const name = optionalString(errs, input, 'name', { max: 300 });
  if (name !== undefined) {
    if (name === '') errs.add('name', 'must not be empty');
    else t.name = name;
  }
  for (const [field, max] of [['owner', 200], ['purpose', 5000]]) {
    const v = optionalString(errs, input, field, { max });
    if (v !== undefined) t[field] = v;
  }
  errs.throwIfAny();
  return t;
}

function buildMilestone(input, existing) {
  const errs = new FieldErrors();
  const t = Object.assign({}, existing || { target: '', exit: '', status: 'active' });
  const status = optionalEnum(errs, input, 'status', GROUP_STATUSES);
  if (status !== undefined) t.status = status;
  if (existing == null && input.name == null) errs.add('name', 'is required');
  const name = optionalString(errs, input, 'name', { max: 300 });
  if (name !== undefined) {
    if (name === '') errs.add('name', 'must not be empty');
    else t.name = name;
  }
  const target = optionalDate(errs, input, 'target');
  if (target !== undefined) t.target = target;
  const exit = optionalString(errs, input, 'exit', { max: 5000 });
  if (exit !== undefined) t.exit = exit;
  errs.throwIfAny();
  return t;
}

// ---------------------------------------------------------------------------
// Markdown / CSV export rendering (byte-identical output to pre-v1)
// ---------------------------------------------------------------------------

function renderTrackerMd(data) {
  const meta = data.meta || {};
  const stamp = meta.updatedAt ? new Date(meta.updatedAt).toISOString() : '';
  const total = (data.tasks || []).length;
  const done = (data.tasks || []).filter((t) => t.status === 'done').length;
  const pct = total ? Math.round((done / total) * 100) : 0;

  const lines = [];
  lines.push('# ' + (meta.title || 'Project') + ' — Tracker');
  lines.push('');
  if (meta.environment) {
    lines.push('> **Environment:** ' + meta.environment);
    lines.push('');
  }
  lines.push('> Generated from the tracker app. Do not edit by hand; edits in the app overwrite this file.');
  if (stamp) lines.push('> Last updated: ' + stamp);
  lines.push('');
  lines.push('Progress: ' + done + '/' + total + ' tasks done (' + pct + '%).');
  lines.push('');

  lines.push('## Workstreams');
  lines.push('');
  lines.push('| # | Workstream | Owner | Done | Purpose |');
  lines.push('|---|---|---|---|---|');
  (data.workstreams || []).forEach((w) => {
    const list = (data.tasks || []).filter((t) => t.workstream === w.id);
    const d = list.filter((t) => t.status === 'done').length;
    lines.push(
      '| ' +
        [w.id, w.name, w.owner || 'TBD', d + '/' + list.length, w.purpose]
          .map(mdCell)
          .join(' | ') +
        ' |'
    );
  });
  lines.push('');

  lines.push('## Milestones');
  lines.push('');
  lines.push('| # | Milestone | Target | Done | Exit criteria |');
  lines.push('|---|---|---|---|---|');
  (data.milestones || []).forEach((m) => {
    const list = (data.tasks || []).filter((t) => t.milestone === m.id);
    const d = list.filter((t) => t.status === 'done').length;
    lines.push(
      '| ' +
        [m.id, m.name, m.target || '', d + '/' + list.length, m.exit]
          .map(mdCell)
          .join(' | ') +
        ' |'
    );
  });
  lines.push('');

  lines.push('## Tasks');
  lines.push('');
  lines.push('| ID | Task | WS | Milestone | Owner | Due | Priority | Status | Tags | Subtasks | Notes |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|');
  (data.tasks || []).forEach((t) => {
    const statusLabel = STATUS_LABEL[t.status] || t.status || '';
    const notesWithReason = t.status === 'cancelled' && t.cancelledReason
      ? '**Cancelled:** ' + t.cancelledReason + (t.notes ? ' — ' + t.notes : '')
      : (t.notes || '');
    lines.push(
      '| ' +
        [
          t.id,
          t.title,
          t.workstream || '',
          t.milestone || '',
          t.owner || '',
          t.due || '',
          t.priority || '',
          statusLabel,
          tagsLabel(t.tags),
          subtasksLabel(t.subtasks),
          notesWithReason,
        ]
          .map(mdCell)
          .join(' | ') +
        ' |'
    );
  });
  lines.push('');

  lines.push('## Risks');
  lines.push('');
  lines.push('| ID | Risk | Impact | Status | Mitigation |');
  lines.push('|---|---|---|---|---|');
  (data.risks || []).forEach((r) => {
    lines.push(
      '| ' +
        [r.id, r.risk, r.impact || '', r.status || '', r.mitigation || '']
          .map(mdCell)
          .join(' | ') +
        ' |'
    );
  });
  lines.push('');
  return lines.join('\n');
}

function renderTasksCsv(data) {
  const header = ['id', 'title', 'workstream', 'milestone', 'owner', 'due', 'priority', 'status', 'cancelledReason', 'tags', 'subtasks', 'notes'];
  const rows = [header.join(',')];
  (data.tasks || []).forEach((t) => {
    rows.push(
      header
        .map((k) => {
          if (k === 'tags') return csvCell(tagsLabel(t.tags));
          if (k === 'subtasks') return csvCell(subtasksLabel(t.subtasks));
          return csvCell(t[k]);
        })
        .join(',')
    );
  });
  return rows.join('\n') + '\n';
}

function renderRisksCsv(data) {
  const header = ['id', 'risk', 'impact', 'status', 'mitigation'];
  const rows = [header.join(',')];
  (data.risks || []).forEach((r) => {
    rows.push(header.map((k) => csvCell(r[k])).join(','));
  });
  return rows.join('\n') + '\n';
}

// Regenerate the human-readable, migration-friendly export files for one project.
// On the postgres backend this is a no-op: there is no writable local disk.
function writeExportsFor(slug, data) {
  if (storage.BACKEND !== 'fs') return;
  const dir = path.join(EXPORTS_DIR, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'TRACKER.md'), renderTrackerMd(data));
  fs.writeFileSync(path.join(dir, 'tasks.csv'), renderTasksCsv(data));
  fs.writeFileSync(path.join(dir, 'risks.csv'), renderRisksCsv(data));
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

// writeFileAtomic is used by writeExportsFor (fs-only derived files).
// All primary document storage goes through lib/storage.

// Atomic write used only for derived export files (fs backend).
function writeFileAtomic(file, contents) {
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, contents);
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* best effort */ }
    throw e;
  }
}

function assertSlug(slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || slug.length > 100) {
    throw badRequest('invalid_slug', 'slug must match ' + SLUG_RE.source);
  }
  return slug;
}

// --- tag vocabulary --------------------------------------------------------
//
// Global tags live beside the registry; project tags live in the project
// document. The vocabulary available to a task is the union of the two,
// compared case-insensitively so "Airgap" and "airgap" are one tag.

const tagKey = (name) => String(name).trim().toLowerCase();

/**
 * The namespace of a tag: the part before the first colon, or null.
 * "si:sosi" -> "si". Derived here rather than left to each client so the
 * convention has one definition -- an agent reading the API sees the same
 * grouping the UI draws.
 */
function tagNamespace(name) {
  const i = String(name).indexOf(':');
  if (i <= 0) return null;
  const ns = String(name).slice(0, i).trim();
  return ns || null;
}

/**
 * Match a tag against a filter that may be exact, "ns:*" for one namespace, or
 * "*:*" for any namespaced tag. Only "*" after the colon is special; nothing
 * else is a wildcard, so ordinary tags keep matching exactly.
 */
function tagMatches(tag, filter) {
  const a = tagKey(tag);
  const f = tagKey(filter);
  if (f === '*:*') return a.includes(':');
  if (f.endsWith(':*')) return a.startsWith(f.slice(0, -1));
  return a === f;
}

async function loadGlobalTags() {
  let result;
  try { result = await storage.getDoc('tags'); } catch (e) {
    throw new ApiError(500, 'tags_corrupt', 'data/tags.json is not valid JSON: ' + e.message);
  }
  if (!result) return [];
  const raw = result.doc;
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw.tags) ? raw.tags : []);
  return list
    .map((t) => (typeof t === 'string' ? { name: t } : t))
    .filter((t) => t && typeof t.name === 'string');
}

async function saveGlobalTags(list) {
  await storage.putDoc('tags', { tags: list });
}

/** Every tag a task in this project may use, deduped, with its scope. */
async function vocabularyFor(projectData) {
  const out = new Map();
  for (const t of await loadGlobalTags()) out.set(tagKey(t.name), { ...t, scope: 'global' });
  for (const t of projectData.tags || []) {
    // A project tag with the same name as a global one is not an error; the
    // union is what matters, and the global definition wins for provenance.
    if (!out.has(tagKey(t.name))) out.set(tagKey(t.name), { ...t, scope: 'project' });
  }
  return out;
}

// Levenshtein, capped: only used to suggest a correction on a rejected tag.
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 99;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let last = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, last + (a[i - 1] === b[j - 1] ? 0 : 1));
      last = tmp;
    }
  }
  return prev[b.length];
}

/** The closest known tag to `name`, if one is close enough to be a typo. */
function suggestTag(name, vocab) {
  let best = null;
  let bestD = 3;
  for (const known of vocab.keys()) {
    const d = editDistance(tagKey(name), known);
    if (d < bestD) { bestD = d; best = known; }
  }
  return best;
}

async function loadPeople() {
  const result = await storage.getDoc('people');
  if (!result) return [];
  const raw = result.doc;
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw.people) ? raw.people : []);
  return list.map((x) => (typeof x === 'string' ? { name: x } : x))
             .filter((x) => x && typeof x.name === 'string');
}

/**
 * The assignable roster is the union of manually registered people and login
 * accounts. Accounts are projected by display name so a newly provisioned
 * password/OIDC user is immediately selectable without a second admin step.
 */
async function loadAssignablePeople() {
  const people = new Map((await loadPeople()).map((p) => [personKey(p.name), { ...p }]));
  for (const user of await auth.listUsers()) {
    const displayName = String(user.displayName || '').trim();
    // "+" is the multi-assignee separator; fall back to the constrained
    // username when an identity provider supplies an ambiguous/long name.
    const name = displayName && displayName.length <= MAX_PERSON_NAME && !displayName.includes('+')
      ? displayName
      : user.username;
    const key = personKey(name);
    const existing = people.get(key) || { name };
    people.set(key, { ...existing, userId: user.id, username: user.username, source: 'user' });
  }
  return Array.from(people.values());
}

async function savePeople(list) {
  await storage.putDoc('people', { people: list });
}

const personKey = (n) => String(n).trim().toLowerCase();

/** Split an owner string into its parts, however it was written. */
function splitOwner(value) {
  return String(value == null ? '' : value)
    .split(/\s*\+\s*/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * Normalise an owner string to the canonical sorted join of registered people.
 * Returns { value } or { unknown: [...] }. Sorting is what collapses
 * "SOSi + Austen" and "Austen + SOSi" into one stored value.
 */
async function canonicalOwner(value) {
  const parts = splitOwner(value);
  if (!parts.length) return { value: '' };
  const known = new Map((await loadAssignablePeople()).map((p) => [personKey(p.name), p.name]));
  const unknown = [];
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const canon = known.get(personKey(part));
    if (!canon) { unknown.push(part); continue; }
    if (seen.has(personKey(canon))) continue;
    seen.add(personKey(canon));
    out.push(canon);
  }
  if (unknown.length) return { unknown };
  out.sort((a, b) => a.localeCompare(b));
  return { value: out.join(OWNER_SEP) };
}

/**
 * Appearance settings: accent color + classification banner.
 *
 * Classification is always instance-wide (settings document). Accent is
 * per signed-in user when multi-user auth is on; otherwise it stays on the
 * shared settings document (open / single-writer mode).
 *
 * Missing or unreadable falls back to defaults rather than throwing. An
 * appearance preference is not worth failing a request over, and the banner is
 * off by default, so a corrupt file cannot silently *hide* a marking that was
 * previously on -- it drops to "no claim made", which is the honest failure.
 */
function defaultSettings() {
  return { accent: DEFAULT_ACCENT, classification: { enabled: false, level: 'unclassified', caveat: '' } };
}

async function loadSettings() {
  const out = defaultSettings();
  const result = await storage.getDoc('settings');
  if (!result) return out;
  const raw = result.doc;
  if (!raw || typeof raw !== 'object') return out;
  if (typeof raw.accent === 'string' && COLOR_RE.test(raw.accent)) out.accent = raw.accent.toLowerCase();
  const c = raw.classification;
  if (c && typeof c === 'object') {
    out.classification.enabled = c.enabled === true;
    if (CLASSIFICATION_LEVELS.some((l) => l.id === c.level)) out.classification.level = c.level;
    if (typeof c.caveat === 'string') out.classification.caveat = c.caveat.slice(0, MAX_CAVEAT);
  }
  return out;
}

async function saveSettings(settings) {
  await storage.putDoc('settings', settings);
}

/** The banner as it should read: the label, plus any caveat after "//". */
function classificationBanner(c) {
  const level = CLASSIFICATION_LEVELS.find((l) => l.id === c.level) || CLASSIFICATION_LEVELS[0];
  return {
    ...level,
    caveat: c.caveat,
    banner: c.caveat ? level.label + '//' + c.caveat : level.label,
  };
}

function resolveAccent(settings, user, multiUser) {
  if (multiUser) {
    const a = user && user.accent;
    if (typeof a === 'string' && COLOR_RE.test(a)) return a.toLowerCase();
    return DEFAULT_ACCENT;
  }
  return settings.accent || DEFAULT_ACCENT;
}

async function settingsPayload(req) {
  const settings = await loadSettings();
  const multiUser = await authLayer.enforceMembership();
  const accent = resolveAccent(settings, req && req.user, multiUser);
  return {
    settings: { ...settings, accent },
    resolved: { accent, classification: classificationBanner(settings.classification) },
    levels: CLASSIFICATION_LEVELS,
    defaults: defaultSettings(),
    scope: multiUser ? 'user' : 'instance',
  };
}

// GET /api/v1/settings
async function getSettings(req, res) {
  sendJson(res, 200, await settingsPayload(req));
}

// PATCH /api/v1/settings
async function updateSettings(req, res) {
  const body = await readBody(req);
  const errs = new FieldErrors();
  const next = await loadSettings();
  const multiUser = await authLayer.enforceMembership();
  let nextUserAccent; // undefined = unchanged; null = reset; string = set
  let accentTouched = false;

  if (body.accent !== undefined) {
    accentTouched = true;
    const v = String(body.accent == null ? '' : body.accent).trim();
    // Empty means "back to the default" -- otherwise the only way to undo a
    // custom accent would be to know the original hex by heart.
    if (!v) {
      if (multiUser) nextUserAccent = null;
      else next.accent = DEFAULT_ACCENT;
    } else if (!COLOR_RE.test(v)) {
      errs.add('accent', 'must be a hex color like "#2f6feb", or "" to reset');
    } else if (multiUser) {
      nextUserAccent = v.toLowerCase();
    } else {
      next.accent = v.toLowerCase();
    }
  }

  if (body.classification !== undefined) {
    if (multiUser) authLayer.requireAdmin(req);
    const c = body.classification;
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      errs.add('classification', 'must be an object');
    } else {
      if (c.enabled !== undefined) {
        if (typeof c.enabled !== 'boolean') errs.add('classification.enabled', 'must be a boolean');
        else next.classification.enabled = c.enabled;
      }
      if (c.level !== undefined) {
        if (!CLASSIFICATION_LEVELS.some((l) => l.id === c.level)) {
          errs.add('classification.level', 'must be one of: ' + CLASSIFICATION_LEVELS.map((l) => l.id).join(', '));
        } else next.classification.level = c.level;
      }
      if (c.caveat !== undefined) {
        const v = String(c.caveat == null ? '' : c.caveat).trim().toUpperCase();
        if (!v) next.classification.caveat = '';
        else if (v.length > MAX_CAVEAT) errs.add('classification.caveat', 'must be at most ' + MAX_CAVEAT + ' characters');
        else if (!CAVEAT_RE.test(v)) errs.add('classification.caveat', 'may contain only letters, digits, spaces and / , ( ) . _ -');
        else next.classification.caveat = v;
      }
    }
  }
  errs.throwIfAny();

  if (multiUser && accentTouched) {
    const user = authLayer.requireUser(req);
    await auth.setUserAccent(user.id, nextUserAccent);
    req.user = await auth.getUserById(user.id);
  }

  const saveGlobal = body.classification !== undefined || (!multiUser && accentTouched);
  if (saveGlobal) {
    await withLock('::settings', async () => { await saveSettings(next); });
  }
  sendJson(res, 200, await settingsPayload(req));
}

async function loadRegistry() {
  const result = await storage.getDoc('registry');
  if (!result) return [];
  return Array.isArray(result.doc) ? result.doc : [];
}

async function saveRegistry(list) {
  await storage.putDoc('registry', list);
}

// Highest numeric suffix across a collection, used to seed the id counters for
// documents written before meta.seq existed.
function maxIdSuffix(items) {
  let max = 0;
  for (const it of items || []) {
    const m = /(\d+)$/.exec(String((it && it.id) || ''));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

// Make a project document safe to operate on: guarantee every collection is an
// array and every id counter exists. Hand-edited files are expected (the README
// tells you to edit the JSON), so a missing `tasks` key must not crash a route.
function normalizeProjectData(data) {
  const d = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  d.meta = d.meta && typeof d.meta === 'object' ? d.meta : {};
  for (const k of ['workstreams', 'milestones', 'tasks', 'risks']) {
    if (!Array.isArray(d[k])) d[k] = [];
  }
  for (const t of d.tasks) {
    if (!Array.isArray(t.tags)) t.tags = [];
    if (!Array.isArray(t.subtasks)) t.subtasks = [];
  }
  // Pre-existing workstreams and milestones have no status; they are active.
  for (const k of ['workstreams', 'milestones']) {
    for (const g of d[k]) if (!GROUP_STATUSES.includes(g.status)) g.status = 'active';
  }
  if (!Array.isArray(d.tags)) {
    // Pre-registry document: seed the project vocabulary from what its tasks
    // already use. Without this, enabling the closed vocabulary would make
    // every existing tagged task fail validation on its next save.
    const seen = new Map();
    for (const t of d.tasks) {
      for (const tag of t.tags) {
        const k = String(tag).trim().toLowerCase();
        if (k && !seen.has(k)) seen.set(k, String(tag).trim());
      }
    }
    d.tags = Array.from(seen.values()).sort((a, b) => a.localeCompare(b)).map((name) => ({ name }));
  }
  d.tags = d.tags
    .map((t) => (typeof t === 'string' ? { name: t } : t))
    .filter((t) => t && typeof t.name === 'string' && t.name.trim())
    .map((t) => ({ ...t, name: t.name.trim() }));
  const seq = d.meta.seq && typeof d.meta.seq === 'object' ? d.meta.seq : {};
  const seeds = {
    task: maxIdSuffix(d.tasks),
    risk: maxIdSuffix(d.risks),
    workstream: maxIdSuffix(d.workstreams),
    milestone: maxIdSuffix(d.milestones),
    subtask: 0,
  };
  for (const k of Object.keys(seeds)) {
    const n = Number(seq[k]);
    seq[k] = Number.isFinite(n) && n >= seeds[k] ? n : seeds[k];
  }
  d.meta.seq = seq;
  return d;
}

const ID_PREFIX = { task: 'T', risk: 'R', workstream: 'WS', milestone: 'M', subtask: 'ST' };

// Monotonic ids. Pre-v1 derived the next id from max(existing), so deleting the
// newest task handed its id to the next one created -- recycling an identifier
// that an external client or MCP session may still be holding.
function allocateId(data, kind) {
  data.meta.seq[kind] = (Number(data.meta.seq[kind]) || 0) + 1;
  return ID_PREFIX[kind] + data.meta.seq[kind];
}

async function loadProject(slug) {
  assertSlug(slug);
  let result;
  try {
    result = await storage.getDoc('project:' + slug);
  } catch (e) {
    throw new ApiError(500, 'project_data_corrupt', 'project "' + slug + '" data file is not valid JSON: ' + e.message);
  }
  if (!result) {
    throw new ApiError(500, 'project_data_missing', 'project "' + slug + '" is in the registry but its data file is unreadable');
  }
  try {
    return normalizeProjectData(result.doc);
  } catch (e) {
    throw new ApiError(500, 'project_data_corrupt', 'project "' + slug + '" data file is not valid JSON: ' + e.message);
  }
}

async function persistProject(slug, data) {
  data.meta.updatedAt = new Date().toISOString();
  await storage.putDoc('project:' + slug, data);
  // Exports are derived. A failure here must not fail the mutation that already
  // committed, but it must be visible rather than silently swallowed.
  try {
    writeExportsFor(slug, data);
  } catch (e) {
    console.error('[export] write failed for ' + slug + ': ' + e.message);
  }
}

// The project document version, surfaced as an ETag and checked by If-Match.
function etagFor(data) {
  const h = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
  return '"' + h.slice(0, 32) + '"';
}

// --- async locks -----------------------------------------------------------

const locks = new Map();

function withLock(key, fn) {
  const prior = locks.get(key) || Promise.resolve();
  // Run regardless of whether the previous holder resolved or rejected.
  const result = prior.then(fn, fn);
  // The queue itself must never hold a rejection, or every later waiter inherits it.
  const tail = result.then(() => {}, () => {});
  locks.set(key, tail);
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return result;
}

const withRegistry = (fn) => withLock('::registry', fn);

// Serialize a read-modify-write of one project. `fn` receives the document read
// fresh inside the lock; returning a value resolves the caller, and the document
// is persisted only if `fn` asks for it via ctx.save().
function withProject(slug, fn) {
  return withLock('project:' + assertSlug(slug), async () => {
    const data = await loadProject(slug);
    let dirty = false;
    const ctx = { data, save: () => { dirty = true; } };
    const out = await fn(ctx);
    if (dirty) await persistProject(slug, data);
    return out;
  });
}

async function projectStats(slug) {
  try {
    const data = await loadProject(slug);
    const tasks = data.tasks;
    return {
      total: tasks.length,
      done: tasks.filter((t) => t.status === 'done').length,
      openRisks: data.risks.filter((r) => r.status !== 'closed').length,
      updatedAt: data.meta.updatedAt || null,
    };
  } catch (e) {
    return { total: 0, done: 0, openRisks: 0, updatedAt: null };
  }
}

async function requireProject(slug) {
  assertSlug(slug);
  const registry = await loadRegistry();
  const entry = registry.find((p) => p.slug === slug);
  if (!entry) throw notFound('no such project: ' + slug);
  return entry;
}

// A STARTER SET, not a fixed taxonomy. These describe *how work is going*
// rather than what it is about, so they are plausible in any project -- but
// they are only a default. They are written once, on first run when
// data/tags.json does not yet exist, and never again; delete any you dislike
// and add your own. Everything about the vocabulary after that is data
// (data/tags.json plus each project's own list), not code.
const UNIVERSAL_TAG_SEED = [
  ['built', 'The thing exists and works.'],
  ['blocked-external', 'Waiting on somebody or something outside the team.'],
  ['decision', 'A choice that needs making, or one worth recording.'],
  ['reference', 'Background material rather than work.'],
  ['runbook', 'Operational steps somebody will follow later.'],
  ['polish', 'Works, but not finished to standard.'],
  ['deferred', 'Consciously postponed.'],
  ['go-no-go', 'Gates a decision to proceed.'],
  ['dry-run', 'A rehearsal against non-production.'],
  ['rehearsal', 'Practising the real thing end to end.'],
  ['docs-drift', 'Documentation no longer matches reality.'],
  ['observability', 'Metrics, logs, tracing, alerting.'],
];

// Create the tag vocabulary on first run after the closed vocabulary landed.
// Project tags are seeded by normalizeProjectData from the tags each project
// already uses; this promotes the universal ones out of project scope so they
// are not duplicated, and persists the result.
async function seedPeopleIfNeeded() {
  const existingPeople = await storage.getDoc('people');
  if (existingPeople) return;
  const seen = new Map();
  for (const entry of await loadRegistry()) {
    let data;
    try { data = await loadProject(entry.slug); } catch (e) { continue; }
    for (const t of data.tasks) {
      for (const part of splitOwner(t.owner)) {
        // "Austen + SOSi" seeds two people, not one compound entry.
        if (!seen.has(personKey(part))) seen.set(personKey(part), part);
      }
    }
  }
  const people = Array.from(seen.values()).sort((a, b) => a.localeCompare(b)).map((name) => ({ name }));
  await savePeople(people);

  // Re-canonicalise every stored owner so the two spellings of a pair collapse.
  let fixed = 0;
  for (const entry of await loadRegistry()) {
    let data;
    try { data = await loadProject(entry.slug); } catch (e) { continue; }
    let dirty = false;
    for (const t of data.tasks) {
      const c = await canonicalOwner(t.owner);
      if (!c.unknown && c.value !== (t.owner || '')) { t.owner = c.value; dirty = true; fixed += 1; }
    }
    if (dirty) await persistProject(entry.slug, data);
  }
  console.log('[people] seeded ' + people.length + ' from existing owners (' +
    people.map((p) => p.name).join(', ') + '); ' + fixed + ' owner value(s) canonicalised');
}

async function seedTagRegistriesIfNeeded() {
  const existingTags = await storage.getDoc('tags');
  if (existingTags) return;
  const globals = UNIVERSAL_TAG_SEED.map(([name, description]) => ({ name, description }));
  await saveGlobalTags(globals);
  const globalKeys = new Set(globals.map((t) => tagKey(t.name)));
  let promoted = 0;
  let seeded = 0;
  for (const entry of await loadRegistry()) {
    let data;
    try {
      data = await loadProject(entry.slug);   // normalize seeds .tags from usage
    } catch (e) {
      console.error('[tags] skipped ' + entry.slug + ': ' + e.message);
      continue;
    }
    const before = data.tags.length;
    data.tags = data.tags.filter((t) => !globalKeys.has(tagKey(t.name)));
    promoted += before - data.tags.length;
    seeded += data.tags.length;
    await persistProject(entry.slug, data);
  }
  console.log('[tags] seeded ' + globals.length + ' universal tags; ' +
    seeded + ' project-scoped across all projects (' + promoted + ' promoted to universal)');
}

// One-time migration: fold a pre-existing single-project data/project.json
// into the multi-project layout.
async function migrateLegacyIfNeeded() {
  await storage.ensureReady();
  const registryExists = await storage.getDoc('registry');
  if (registryExists) return;
  const registry = [];
  if (storage.BACKEND === 'fs' && fs.existsSync(LEGACY_DATA_FILE)) {
    try {
      const raw = normalizeProjectData(JSON.parse(fs.readFileSync(LEGACY_DATA_FILE, 'utf8')));
      const title = raw.meta.title || 'Project';
      const slug = slugify(title);
      await storage.putDoc('project:' + slug, raw);
      registry.push({ slug, name: title, color: DEFAULT_COLOR, createdAt: new Date().toISOString(), archived: false });
      writeExportsFor(slug, raw);
      console.log('[migrate] folded legacy data/project.json into project "' + slug + '"');
    } catch (e) {
      console.error('[migrate] legacy migration failed: ' + e.message);
    }
  }
  await saveRegistry(registry);
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function sendJson(res, code, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  }, headers || {}));
  res.end(body);
}

function sendText(res, code, text, type, headers) {
  res.writeHead(code, Object.assign({
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(text),
  }, headers || {}));
  res.end(text);
}

function sendError(res, err) {
  const status = err instanceof ApiError ? err.status : 500;
  const code = err instanceof ApiError ? err.code : 'internal_error';
  const message = status === 500 && !(err instanceof ApiError)
    ? 'internal server error'
    : err.message;
  const payload = { error: { code, message } };
  if (err instanceof ApiError && err.details) payload.error.details = err.details;
  if (status === 500) console.error('[error] ' + (err && err.stack ? err.stack : err));
  sendJson(res, status, payload, err instanceof ApiError && err.headers ? err.headers : undefined);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        // Stop accumulating, but do NOT destroy the socket here: tearing it down
        // before the response is written means the client sees a connection
        // reset instead of the 413, and (with keep-alive) the next request on
        // that pooled socket fails too. Pause instead and let the handler reply;
        // the response carries Connection: close, so the socket is retired
        // cleanly once the status has actually been delivered.
        req.pause();
        const err = new ApiError(413, 'payload_too_large', 'request body exceeds ' + MAX_BODY_BYTES + ' bytes');
        err.headers = { Connection: 'close' };
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!size) return resolve({});
      // Concatenate as Buffers, then decode once. Appending each chunk to a
      // string instead would corrupt any multi-byte UTF-8 character that
      // straddles a chunk boundary.
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (e) {
        return reject(badRequest('invalid_json', 'request body is not valid JSON'));
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(badRequest('invalid_body', 'request body must be a JSON object'));
      }
      resolve(parsed);
    });
    req.on('error', (e) => {
      if (settled) return;
      settled = true;
      reject(e);
    });
  });
}

// Multi-user auth + legacy shared API_TOKEN. See lib/auth-routes.js.
const authLayer = createAuthLayer({
  ApiError,
  readBody,
  sendJson,
  getProjectSlugs: async () => (await loadRegistry()).map((p) => p.slug),
});

async function checkAuth(req, pathname) {
  const rel = (pathname || '').slice(API_BASE.length) || '/';
  const pathOnly = rel.split('?')[0];
  if (authLayer.isPublicAuthPath(pathOnly)) {
    // Login/setup/meta must work without a credential. Still attach a user
    // when a valid bearer is present so /meta can reflect the caller later.
    try {
      await authLayer.resolveAuth(req, { apiToken: API_TOKEN });
    } catch (_) {
      req.user = null;
    }
    return;
  }
  await authLayer.resolveAuth(req, { apiToken: API_TOKEN });
}

async function requireProjectAccess(req, slug, minRole) {
  await authLayer.requireProjectAccess(req, slug, minRole);
}

function corsHeaders() {
  if (!CORS_ORIGIN) return {};
  return {
    'Access-Control-Allow-Origin': CORS_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, If-Match',
    'Access-Control-Expose-Headers': 'ETag',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin',
  };
}

// If-Match turns a blind overwrite into a detectable conflict: a client that
// read version X can refuse to clobber a change made since.
function checkIfMatch(req, data) {
  const want = req.headers['if-match'];
  if (!want || want === '*') return;
  const current = etagFor(data);
  const given = String(want).split(',').map((s) => s.trim());
  if (!given.includes(current)) {
    throw new ApiError(412, 'precondition_failed',
      'If-Match does not match the current project version (' + current + '); re-read and retry');
  }
}

function methodNotAllowed(allowed) {
  const err = new ApiError(405, 'method_not_allowed', 'allowed: ' + allowed.join(', '));
  err.headers = { Allow: allowed.join(', ') };
  return err;
}

function serveStatic(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(req.url.split('?')[0]);
  } catch (e) {
    return sendText(res, 400, 'Bad request', 'text/plain; charset=utf-8');
  }
  if (urlPath === '/') urlPath = '/index.html';
  // Resolve, then confirm containment with a trailing separator. Comparing with
  // a bare startsWith would also accept a sibling like `<PUBLIC_DIR>-evil`.
  const filePath = path.resolve(PUBLIC_DIR, '.' + path.posix.normalize(urlPath));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return sendText(res, 403, 'Forbidden', 'text/plain; charset=utf-8');
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) return sendText(res, 404, 'Not found', 'text/plain; charset=utf-8');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

// GET /api/v1/projects[?archived=true|false]
//
// Returns every project by default, archived included. The `archived` filter is
// opt-in on purpose: a list endpoint that hides rows unless you pass a flag is a
// trap. The bundled UI relies on receiving archived entries so it can offer an
// "Unarchive" button -- filtering them out by default would make an archived
// project unreachable from the UI.
async function listProjects(req, res) {
  const registry = await loadRegistry();
  const archived = getQuery(req).get('archived');
  let visible = registry
    .filter((p) => archived == null || archived === '' || String(Boolean(p.archived)) === archived);
  if (await authLayer.enforceMembership()) {
    visible = await access.filterProjectsForUser(req.user, visible);
  }
  const out = await Promise.all(visible.map(async (p) => Object.assign({}, p, await projectStats(p.slug))));
  sendJson(res, 200, { projects: out });
}

// POST /api/v1/projects
async function createProject(req, res) {
  const body = await readBody(req);
  const errs = new FieldErrors();
  const name = optionalString(errs, body, 'name', { max: 300 });
  if (body.name == null) errs.add('name', 'is required');
  else if (name === '') errs.add('name', 'must not be empty');
  if (body.color != null && !COLOR_RE.test(String(body.color))) {
    errs.add('color', 'must be a hex colour like #7511e2');
  }
  let cloneFrom;
  if (body.cloneFrom != null) {
    cloneFrom = String(body.cloneFrom);
    // Validated against the registry below. Pre-v1 passed this string straight
    // into a path join with no format check and no existence check, which let a
    // caller read any .json file on the host and copy parts of it into a project.
    if (!SLUG_RE.test(cloneFrom)) errs.add('cloneFrom', 'must be a valid project slug');
  }
  errs.throwIfAny();

  const entry = await withRegistry(async () => {
    const registry = await loadRegistry();
    if (cloneFrom && !registry.some((p) => p.slug === cloneFrom)) {
      throw badRequest('clone_source_missing', 'no such project to clone from: ' + cloneFrom);
    }
    const base = slugify(name);
    const taken = new Set(registry.map((p) => p.slug));
    let slug = base;
    let i = 2;
    while (taken.has(slug)) slug = base + '-' + i++;

    const data = normalizeProjectData({
      meta: { title: name, subtitle: '', environment: '' },
      workstreams: [],
      milestones: [],
      tasks: [],
      risks: [],
    });
    if (cloneFrom) {
      const source = await loadProject(cloneFrom);
      data.workstreams = JSON.parse(JSON.stringify(source.workstreams));
      data.milestones = JSON.parse(JSON.stringify(source.milestones));
      data.meta.seq.workstream = maxIdSuffix(data.workstreams);
      data.meta.seq.milestone = maxIdSuffix(data.milestones);
    }
    data.meta.updatedAt = new Date().toISOString();
    await storage.putDoc('project:' + slug, data);
    try {
      writeExportsFor(slug, data);
    } catch (e) {
      console.error('[export] write failed for ' + slug + ': ' + e.message);
    }

    const created = {
      slug,
      name,
      color: body.color ? String(body.color) : DEFAULT_COLOR,
      createdAt: new Date().toISOString(),
      archived: false,
    };
    registry.push(created);
    await saveRegistry(registry);
    return created;
  });

  // Creator becomes project owner when multi-user ACLs are in play.
  if (req.user && !req.user.isServiceToken) {
    await access.setMember(entry.slug, req.user.id, 'owner');
  }

  sendJson(res, 201, Object.assign({}, entry, await projectStats(entry.slug)), {
    Location: API_BASE + '/projects/' + entry.slug,
  });
}

// GET /api/v1/projects/:slug
async function getProject(req, res, { slug }) {
  await requireProjectAccess(req, slug, 'viewer');
  const entry = await requireProject(slug);
  sendJson(res, 200, Object.assign({}, entry, await projectStats(slug)));
}

// PATCH /api/v1/projects/:slug
async function updateProject(req, res, { slug }) {
  await requireProjectAccess(req, slug, 'owner');
  await requireProject(slug);
  const body = await readBody(req);
  const errs = new FieldErrors();
  const name = optionalString(errs, body, 'name', { max: 300 });
  if (name === '') errs.add('name', 'must not be empty');
  if (body.color != null && !COLOR_RE.test(String(body.color))) {
    errs.add('color', 'must be a hex colour like #7511e2');
  }
  if (body.archived != null && typeof body.archived !== 'boolean') {
    errs.add('archived', 'must be a boolean');
  }
  errs.throwIfAny();

  const entry = await withRegistry(async () => {
    const registry = await loadRegistry();
    const idx = registry.findIndex((p) => p.slug === slug);
    if (idx === -1) throw notFound('no such project: ' + slug);
    if (name) registry[idx].name = name;
    if (body.color != null) registry[idx].color = String(body.color);
    if (body.archived != null) registry[idx].archived = !!body.archived;
    await saveRegistry(registry);
    return registry[idx];
  });

  // Keep the project document's title in step with its registry name.
  if (name) {
    await withProject(slug, ({ data, save }) => {
      if (data.meta.title !== name) {
        data.meta.title = name;
        save();
      }
    });
  }
  sendJson(res, 200, Object.assign({}, entry, await projectStats(slug)));
}

// DELETE /api/v1/projects/:slug
async function deleteProject(req, res, { slug }) {
  await requireProjectAccess(req, slug, 'owner');
  await requireProject(slug);
  await withRegistry(async () => {
    const registry = await loadRegistry();
    const idx = registry.findIndex((p) => p.slug === slug);
    if (idx === -1) throw notFound('no such project: ' + slug);
    registry.splice(idx, 1);
    await saveRegistry(registry);
    // Take the project lock so an in-flight mutation can't delete while another write is active.
    await withLock('project:' + slug, async () => {
      await storage.delDoc('project:' + slug);
      if (storage.BACKEND === 'fs') {
        try { fs.rmSync(path.join(EXPORTS_DIR, slug), { recursive: true, force: true }); } catch (e) { /* ignore */ }
      }
    });
  });
  await access.deleteProjectMembers(slug);
  res.writeHead(204);
  res.end();
}

// GET /api/v1/projects/:slug/state
async function getState(req, res, { slug }) {
  await requireProject(slug);
  const data = await loadProject(slug);
  sendJson(res, 200, data, { ETag: etagFor(data) });
}

// Generic collection plumbing shared by tasks/risks/workstreams/milestones.
const COLLECTIONS = {
  tasks: { key: 'tasks', kind: 'task', build: buildTask, label: 'task' },
  risks: { key: 'risks', kind: 'risk', build: buildRisk, label: 'risk' },
  workstreams: { key: 'workstreams', kind: 'workstream', build: buildWorkstream, label: 'workstream' },
  milestones: { key: 'milestones', kind: 'milestone', build: buildMilestone, label: 'milestone' },
};

function getQuery(req) {
  return new URL(req.url, 'http://localhost').searchParams;
}

// GET /api/v1/projects/:slug/<collection>
async function listItems(req, res, { slug, collection }) {
  await requireProject(slug);
  const spec = COLLECTIONS[collection];
  const data = await loadProject(slug);
  let items = data[spec.key];

  if (collection === 'tasks') {
    const q = getQuery(req);
    const filters = [
      ['status', (t, v) => t.status === v],
      ['priority', (t, v) => t.priority === v],
      ['workstream', (t, v) => t.workstream === v],
      ['milestone', (t, v) => t.milestone === v],
      ['owner', (t, v) => String(t.owner || '').toLowerCase() === v.toLowerCase()],
      // Exact, or a namespace glob. Tags are namespaced (si:sosi, isv:poolside),
      // and with exact matching only, "everything with a partner of any kind"
      // takes one query per namespace -- which is how a taxonomy stops getting
      // used. "isv:*" matches a namespace, "*:*" matches every namespaced tag.
      ['tag', (t, v) => (t.tags || []).some((x) => tagMatches(x, v))],
    ];
    for (const [param, pred] of filters) {
      const v = q.get(param);
      if (v != null && v !== '') items = items.filter((t) => pred(t, v));
    }
    const search = (q.get('q') || '').trim().toLowerCase();
    if (search) {
      items = items.filter((t) =>
        String(t.title || '').toLowerCase().includes(search) ||
        String(t.notes || '').toLowerCase().includes(search));
    }
  }

  const total = items.length;
  const q = getQuery(req);
  const limit = q.has('limit') ? Math.max(0, Math.min(1000, Number(q.get('limit')) || 0)) : null;
  const offset = Math.max(0, Number(q.get('offset')) || 0);
  const page = limit == null ? items.slice(offset) : items.slice(offset, offset + limit);

  sendJson(res, 200, { [spec.key]: page, total, offset, limit }, { ETag: etagFor(data) });
}

// GET /api/v1/projects/:slug/<collection>/:id
async function getItem(req, res, { slug, collection, id }) {
  await requireProject(slug);
  const spec = COLLECTIONS[collection];
  const data = await loadProject(slug);
  const item = data[spec.key].find((x) => x.id === id);
  if (!item) throw notFound('no such ' + spec.label + ': ' + id);
  sendJson(res, 200, item, { ETag: etagFor(data) });
}

// POST /api/v1/projects/:slug/<collection>
async function createItem(req, res, { slug, collection }) {
  await requireProject(slug);
  const spec = COLLECTIONS[collection];
  const body = await readBody(req);
  const item = await withProject(slug, async ({ data, save }) => {
    checkIfMatch(req, data);
    const built = await spec.build(body, null, data);
    built.id = allocateId(data, spec.kind);
    data[spec.key].push(built);
    save();
    return built;
  });
  sendJson(res, 201, item, {
    Location: API_BASE + '/projects/' + slug + '/' + collection + '/' + item.id,
  });
}

// PATCH /api/v1/projects/:slug/<collection>/:id
async function updateItem(req, res, { slug, collection, id }) {
  await requireProject(slug);
  const spec = COLLECTIONS[collection];
  const body = await readBody(req);
  const item = await withProject(slug, async ({ data, save }) => {
    checkIfMatch(req, data);
    const idx = data[spec.key].findIndex((x) => x.id === id);
    if (idx === -1) throw notFound('no such ' + spec.label + ': ' + id);
    const built = await spec.build(body, data[spec.key][idx], data);
    built.id = id; // ids are server-owned and never patchable
    data[spec.key][idx] = built;
    save();
    return built;
  });
  sendJson(res, 200, item);
}

// DELETE /api/v1/projects/:slug/<collection>/:id
async function deleteItem(req, res, { slug, collection, id }) {
  await requireProject(slug);
  const spec = COLLECTIONS[collection];
  const force = getQuery(req).get('force') === 'true';
  let cleared = [];
  const out = await withProject(slug, ({ data, save }) => {
    checkIfMatch(req, data);
    const idx = data[spec.key].findIndex((x) => x.id === id);
    if (idx === -1) throw notFound('no such ' + spec.label + ': ' + id);
    // Deleting a workstream/milestone would otherwise leave tasks pointing at a
    // vanished id, which the exports render as a dangling reference. Refused by
    // default; force clears the reference from those tasks first. The tasks
    // themselves are never deleted.
    if (collection === 'workstreams' || collection === 'milestones') {
      const field = collection === 'workstreams' ? 'workstream' : 'milestone';
      const refs = data.tasks.filter((t) => t[field] === id).map((t) => t.id);
      if (refs.length && !force) {
        throw new ApiError(409, 'still_referenced',
          spec.label + ' ' + id + ' is still referenced by ' + refs.length + ' task(s): ' + refs.join(', ') +
          '. Re-send with ?force=true to clear it from them and delete it.');
      }
      for (const t of data.tasks) if (t[field] === id) t[field] = '';
      cleared = refs;
    }
    data[spec.key].splice(idx, 1);
    save();
    return { deleted: id, cleared };
  });
  if (!force) { res.writeHead(204); return res.end(); }
  sendJson(res, 200, out);
}

function validateTagName(errs, name) {
  const v = String(name == null ? '' : name).trim();
  if (!v) errs.add('name', 'is required');
  else if (v.length > MAX_TAG_NAME) errs.add('name', 'must be at most ' + MAX_TAG_NAME + ' characters');
  else if (!TAG_NAME_RE.test(v)) errs.add('name', 'may contain only letters, digits, spaces, colons, hyphens and underscores');
  return v;
}

/** How many tasks use each tag, across one project or all of them. */
async function tagUsage(slugs) {
  const counts = new Map();
  for (const slug of slugs) {
    let data;
    try { data = await loadProject(slug); } catch (e) { continue; }
    for (const t of data.tasks) {
      for (const tag of t.tags) {
        const k = tagKey(tag);
        counts.set(k, (counts.get(k) || 0) + 1);
      }
    }
  }
  return counts;
}

// GET /api/v1/tags — the global vocabulary, with usage across every project.
async function listGlobalTags(req, res) {
  const slugs = (await loadRegistry()).map((p) => p.slug);
  const uses = await tagUsage(slugs);
  const tags = (await loadGlobalTags())
    .map((t) => ({ ...t, scope: 'global', namespace: tagNamespace(t.name), uses: uses.get(tagKey(t.name)) || 0 }))
    .sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name));
  sendJson(res, 200, { tags, total: tags.length });
}

// POST /api/v1/tags — register a global tag.
async function createGlobalTag(req, res) {
  const body = await readBody(req);
  const errs = new FieldErrors();
  const name = validateTagName(errs, body.name);
  const description = optionalString(errs, body, 'description', { max: 500 });
  errs.throwIfAny();

  const tag = await withLock('::tags', async () => {
    const list = await loadGlobalTags();
    if (list.some((t) => tagKey(t.name) === tagKey(name))) {
      throw new ApiError(409, 'tag_exists', 'a global tag named "' + name + '" already exists');
    }
    const created = description ? { name, description } : { name };
    list.push(created);
    list.sort((a, b) => a.name.localeCompare(b.name));
    await saveGlobalTags(list);
    return created;
  });
  sendJson(res, 201, Object.assign({ scope: 'global', uses: 0 }, tag),
    { Location: API_BASE + '/tags/' + encodeURIComponent(tag.name) });
}

/** Strip a tag from every task in `slug`. Returns how many tasks changed. */
async function untagProject(slug, name) {
  const data = await loadProject(slug);
  let n = 0;
  for (const t of data.tasks) {
    const next = t.tags.filter((x) => tagKey(x) !== tagKey(name));
    if (next.length !== t.tags.length) { t.tags = next; n += 1; }
  }
  if (n) await persistProject(slug, data);
  return n;
}

// DELETE /api/v1/tags/:name[?force=true]
//
// Refused by default while the tag is in use -- an agent or a script should not
// strip a tag off eighteen tasks as a side effect of tidying a vocabulary.
// `force=true` is the deliberate version: it untags first, then deletes, and
// reports what it touched.
async function deleteGlobalTag(req, res, { name }) {
  const force = getQuery(req).get('force') === 'true';
  const out = await withLock('::tags', async () => {
    const list = await loadGlobalTags();
    const idx = list.findIndex((t) => tagKey(t.name) === tagKey(name));
    if (idx === -1) throw notFound('no such global tag: ' + name);

    // A project that defines the tag itself keeps it valid, so it is neither a
    // blocker nor something to strip.
    const affected = [];
    const users = [];
    for (const p of await loadRegistry()) {
      let data;
      try { data = await loadProject(p.slug); } catch (e) { continue; }
      if ((data.tags || []).some((t) => tagKey(t.name) === tagKey(name))) continue;
      const hits = data.tasks.filter((t) => t.tags.some((x) => tagKey(x) === tagKey(name)));
      if (hits.length) affected.push(p.slug);
      hits.forEach((t) => users.push(p.slug + '/' + t.id));
    }
    if (users.length && !force) {
      throw new ApiError(409, 'still_referenced',
        'tag "' + name + '" is still used by ' + users.length + ' task(s): ' + users.slice(0, 10).join(', ') +
        (users.length > 10 ? ', …' : '') + '. Re-send with ?force=true to remove it from them and delete it.');
    }
    let untagged = 0;
    for (const slug of affected) untagged += await untagProject(slug, name);
    list.splice(idx, 1);
    await saveGlobalTags(list);
    return { deleted: name, scope: 'global', untagged, projects: affected };
  });
  if (!force) { res.writeHead(204); return res.end(); }
  sendJson(res, 200, out);
}


/** Lock two projects at once, in a stable order so opposing moves can't deadlock. */
function withTwoProjects(a, b, fn) {
  const [first, second] = [assertSlug(a), assertSlug(b)].sort();
  return withLock('project:' + first, () => withLock('project:' + second, async () => {
    const data = { [a]: await loadProject(a), [b]: await loadProject(b) };
    const dirty = new Set();
    const out = await fn({ data, save: (slug) => dirty.add(slug) });
    for (const slug of dirty) await persistProject(slug, data[slug]);
    return out;
  }));
}

// POST /api/v1/projects/:slug/tasks/:id/transfer  { target, mode }
//
// Move or copy a task into another project. Ids, workstreams, milestones and
// tags are all project-scoped, so none of them can be carried over blindly:
//   - the task gets a fresh id in the target;
//   - workstream/milestone are re-pointed to a same-NAMED one if the target has
//     it, and cleared otherwise;
//   - tags survive only if the target's vocabulary has them.
// Everything that could not be carried is reported back rather than dropped
// silently, so the caller can see what the transfer cost.
async function transferTask(req, res, { slug, id }) {
  await requireProject(slug);
  const body = await readBody(req);
  const errs = new FieldErrors();
  const mode = optionalEnum(errs, body, 'mode', ['move', 'copy']) || 'move';
  if (body.target == null) errs.add('target', 'is required');
  const target = String(body.target || '');
  if (body.target != null && !SLUG_RE.test(target)) errs.add('target', 'must be a valid project slug');
  errs.throwIfAny();
  if (target === slug) throw badRequest('same_project', 'the target project is the source project');
  await requireProject(target);

  const result = await withTwoProjects(slug, target, async ({ data, save }) => {
    const src = data[slug];
    const dst = data[target];
    checkIfMatch(req, src);

    const task = src.tasks.find((t) => t.id === id);
    if (!task) throw notFound('no such task: ' + id);

    const report = { droppedTags: [], clearedWorkstream: null, clearedMilestone: null,
                     remappedWorkstream: null, remappedMilestone: null };

    const copy = JSON.parse(JSON.stringify(task));
    copy.id = allocateId(dst, 'task');
    copy.subtasks = (copy.subtasks || []).map((st) => ({ ...st, id: allocateId(dst, 'subtask') }));

    // Re-point structural references by name where the target has an equivalent.
    for (const [field, coll, kind] of [['workstream', 'workstreams', 'Workstream'], ['milestone', 'milestones', 'Milestone']]) {
      const ref = copy[field];
      if (!ref) { copy[field] = ''; continue; }
      const from = (src[coll] || []).find((x) => x.id === ref);
      const match = from && (dst[coll] || []).find((x) => x.name.toLowerCase() === String(from.name).toLowerCase());
      if (match) {
        copy[field] = match.id;
        report['remapped' + kind] = { from: ref, to: match.id, name: match.name };
      } else {
        copy[field] = '';
        report['cleared' + kind] = from ? from.name : ref;
      }
    }

    // Tags are a closed vocabulary per project; keep only what the target knows.
    const vocab = await vocabularyFor(dst);
    const keep = [];
    for (const tag of copy.tags || []) {
      if (vocab.has(tagKey(tag))) keep.push(tag);
      else report.droppedTags.push(tag);
    }
    copy.tags = keep;

    dst.tasks.push(copy);
    save(target);

    if (mode === 'move') {
      src.tasks.splice(src.tasks.indexOf(task), 1);
      save(slug);
    }
    return { mode, from: slug, to: target, sourceId: id, task: copy, report };
  });

  sendJson(res, 201, result, {
    Location: API_BASE + '/projects/' + target + '/tasks/' + result.task.id,
  });
}


/**
 * Rename a tag across the given projects' tasks. If `to` already exists in a
 * project's vocabulary this is a MERGE: tasks carrying both end up with one.
 * Returns per-project counts of tasks touched.
 *
 * Merging can only ever reduce a task's tag count, so the 4-tag cap cannot be
 * violated by this operation.
 */
async function retagAcross(slugs, from, to) {
  const touched = {};
  for (const slug of slugs) {
    let data;
    try { data = await loadProject(slug); } catch (e) { continue; }
    let n = 0;
    for (const t of data.tasks) {
      if (!t.tags.some((x) => tagKey(x) === tagKey(from))) continue;
      const next = [];
      const seen = new Set();
      for (const tag of t.tags) {
        const name = tagKey(tag) === tagKey(from) ? to : tag;
        if (seen.has(tagKey(name))) continue;   // the merge case
        seen.add(tagKey(name));
        next.push(name);
      }
      t.tags = next;
      n += 1;
    }
    // Drop a now-redundant project entry when merging into an existing name.
    const before = data.tags.length;
    if (tagKey(from) !== tagKey(to)) {
      const hasTo = data.tags.some((x) => tagKey(x.name) === tagKey(to));
      data.tags = data.tags.filter((x) => tagKey(x.name) !== tagKey(from) || !hasTo);
      data.tags = data.tags.map((x) => (tagKey(x.name) === tagKey(from) ? { ...x, name: to } : x));
    }
    if (n || data.tags.length !== before) {
      await persistProject(slug, data);
      touched[slug] = n;
    }
  }
  return touched;
}

// PATCH /api/v1/tags/:name — rename (cascading across every project), merge
// into an existing tag, or edit the description.
async function updateGlobalTag(req, res, { name }) {
  const body = await readBody(req);
  const errs = new FieldErrors();
  const rename = body.name != null ? validateTagName(errs, body.name) : undefined;
  const description = optionalString(errs, body, 'description', { max: 500 });
  const scope = optionalEnum(errs, body, 'scope', ['project', 'global']);
  if (scope === 'project' && !body.slug) errs.add('slug', 'is required when demoting to project scope');
  errs.throwIfAny();

  // Demote to a single project. Refused if any OTHER project's tasks use it --
  // they would be left carrying a tag no vocabulary contains, and their next
  // save would fail validation.
  if (scope === 'project') {
    const target = assertSlug(String(body.slug));
    await requireProject(target);
    const demoted = await withLock('::tags', async () => {
      const globals = await loadGlobalTags();
      const idx = globals.findIndex((t) => tagKey(t.name) === tagKey(name));
      if (idx === -1) throw notFound('no such global tag: ' + name);

      const strays = [];
      for (const p of await loadRegistry()) {
        if (p.slug === target) continue;
        let d;
        try { d = await loadProject(p.slug); } catch (e) { continue; }
        for (const t of d.tasks) {
          if (t.tags.some((x) => tagKey(x) === tagKey(name))) strays.push(p.slug + '/' + t.id);
        }
      }
      if (strays.length) {
        throw new ApiError(409, 'still_referenced',
          'tag "' + name + '" is used outside ' + target + ' by ' + strays.length +
          ' task(s): ' + strays.slice(0, 10).join(', ') + (strays.length > 10 ? ', …' : '') +
          '. Untag them, or keep the tag global.');
      }
      const entry = globals[idx];
      globals.splice(idx, 1);
      await saveGlobalTags(globals);

      const d = await loadProject(target);
      if (!d.tags.some((t) => tagKey(t.name) === tagKey(entry.name))) {
        d.tags.push(description !== undefined ? { ...entry, description } : entry);
        d.tags.sort((a, b) => a.name.localeCompare(b.name));
        await persistProject(target, d);
      }
      return { name: entry.name, scope: 'project', demotedTo: target };
    });
    return sendJson(res, 200, demoted);
  }

  const out = await withLock('::tags', async () => {
    const list = await loadGlobalTags();
    const idx = list.findIndex((t) => tagKey(t.name) === tagKey(name));
    if (idx === -1) throw notFound('no such global tag: ' + name);
    if (description !== undefined) list[idx].description = description;

    let merged = false;
    let touched = {};
    if (rename && tagKey(rename) !== tagKey(name)) {
      const clash = list.findIndex((t) => tagKey(t.name) === tagKey(rename));
      merged = clash !== -1 && clash !== idx;
      // A global rename has to reach every project's tasks, or they would be
      // left carrying a tag no vocabulary contains.
      touched = await retagAcross((await loadRegistry()).map((p) => p.slug), name, rename);
      if (merged) list.splice(idx, 1);
      else list[idx].name = rename;
    } else if (rename) {
      list[idx].name = rename;   // case-only change
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    await saveGlobalTags(list);
    return { name: rename || list[idx].name, scope: 'global', merged, retagged: touched };
  });
  sendJson(res, 200, out);
}

// PATCH /api/v1/projects/:slug/tags/:name — same, scoped to one project.
async function updateProjectTag(req, res, { slug, name }) {
  await requireProject(slug);
  const body = await readBody(req);
  const errs = new FieldErrors();
  const rename = body.name != null ? validateTagName(errs, body.name) : undefined;
  const description = optionalString(errs, body, 'description', { max: 500 });
  errs.throwIfAny();

  const scope = optionalEnum(errs, body, 'scope', ['project', 'global']);
  errs.throwIfAny();

  if (rename && (await loadGlobalTags()).some((t) => tagKey(t.name) === tagKey(rename))) {
    throw new ApiError(409, 'tag_exists',
      '"' + rename + '" is a global tag; merge into it from the global endpoint instead');
  }

  // Promote to the global vocabulary. Tasks already carrying it need no change
  // -- the tag simply resolves from the global list instead of this project's.
  if (scope === 'global') {
    const promoted = await withLock('::tags', async () => {
      const data = await loadProject(slug);
      const idx = (data.tags || []).findIndex((t) => tagKey(t.name) === tagKey(name));
      if (idx === -1) throw notFound('no such project tag: ' + name);
      const entry = data.tags[idx];

      const globals = await loadGlobalTags();
      if (globals.some((t) => tagKey(t.name) === tagKey(entry.name))) {
        throw new ApiError(409, 'tag_exists', '"' + entry.name + '" is already a global tag');
      }
      globals.push(description !== undefined ? { ...entry, description } : entry);
      globals.sort((a, b) => a.name.localeCompare(b.name));
      await saveGlobalTags(globals);

      // Any other project defining the same name locally is now redundant --
      // the union would resolve it globally anyway, so leaving duplicates just
      // creates two places to edit one tag.
      const cleaned = [];
      for (const p of await loadRegistry()) {
        let d;
        try { d = await loadProject(p.slug); } catch (e) { continue; }
        const before = d.tags.length;
        d.tags = d.tags.filter((t) => tagKey(t.name) !== tagKey(entry.name));
        if (d.tags.length !== before) { await persistProject(p.slug, d); cleaned.push(p.slug); }
      }
      return { name: entry.name, scope: 'global', promotedFrom: slug, localCopiesRemoved: cleaned };
    });
    return sendJson(res, 200, promoted);
  }

  const out = await withLock('::tags', async () => {
    const data = await loadProject(slug);
    const idx = (data.tags || []).findIndex((t) => tagKey(t.name) === tagKey(name));
    if (idx === -1) {
      const global = (await loadGlobalTags()).some((t) => tagKey(t.name) === tagKey(name));
      throw notFound(global
        ? 'tag "' + name + '" is global, not project-scoped; use PATCH /api/v1/tags/' + name
        : 'no such project tag: ' + name);
    }
    if (description !== undefined) data.tags[idx].description = description;
    let merged = false;
    let touched = {};
    if (rename && tagKey(rename) !== tagKey(name)) {
      merged = data.tags.some((t, i) => i !== idx && tagKey(t.name) === tagKey(rename));
      await persistProject(slug, data);
      touched = await retagAcross([slug], name, rename);
    } else {
      if (rename) data.tags[idx].name = rename;
      data.tags.sort((a, b) => a.name.localeCompare(b.name));
      await persistProject(slug, data);
    }
    return { name: rename || name, scope: 'project', merged, retagged: touched };
  });
  sendJson(res, 200, out);
}

// POST /api/v1/projects/:slug/(workstreams|milestones)/:id/complete
//
// Mark a container of work complete. `closeTasks` also moves its still-open
// tasks to done -- the common case being "everything here is finished, tidy it
// up in one action" rather than clicking through each task.
//
// Cancelled tasks are left alone: cancelled is a decision, not an omission, and
// silently flipping it to done would rewrite history.
async function completeGroup(req, res, { slug, collection, id }) {
  await requireProject(slug);
  const spec = COLLECTIONS[collection];
  const body = await readBody(req);
  const errs = new FieldErrors();
  const status = optionalEnum(errs, body, 'status', GROUP_STATUSES) || 'complete';
  if (body.closeTasks != null && typeof body.closeTasks !== 'boolean') {
    errs.add('closeTasks', 'must be a boolean');
  }
  errs.throwIfAny();

  const out = await withProject(slug, ({ data, save }) => {
    checkIfMatch(req, data);
    const item = data[spec.key].find((x) => x.id === id);
    if (!item) throw notFound('no such ' + spec.label + ': ' + id);
    const field = collection === 'workstreams' ? 'workstream' : 'milestone';

    const mine = data.tasks.filter((t) => t[field] === id);
    const open = mine.filter((t) => t.status !== 'done' && t.status !== 'cancelled');

    let closed = [];
    if (body.closeTasks) {
      for (const t of open) { t.status = 'done'; delete t.cancelledReason; closed.push(t.id); }
    }
    item.status = status;
    save();
    return {
      id, status,
      tasks: mine.length,
      closed,
      // What is still open after this. Non-empty means the container was marked
      // complete with work outstanding, which is allowed but worth surfacing.
      stillOpen: mine.filter((t) => t.status !== 'done' && t.status !== 'cancelled').map((t) => t.id),
    };
  });
  sendJson(res, 200, out);
}

// GET /api/v1/projects/:slug/tags
//
// The vocabulary available to this project -- global plus project-scoped --
// with usage counts. Pre-v1 this returned only the distinct strings in use,
// which could not tell you what you were allowed to use.
async function listTags(req, res, { slug }) {
  await requireProject(slug);
  const data = await loadProject(slug);
  const uses = await tagUsage([slug]);
  const tags = Array.from((await vocabularyFor(data)).values())
    .map((t) => ({ ...t, namespace: tagNamespace(t.name), uses: uses.get(tagKey(t.name)) || 0 }))
    .sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name));
  sendJson(res, 200, {
    tags,
    total: tags.length,
    // Surfaced so the sprawl is visible rather than something you have to go
    // looking for.
    unused: tags.filter((t) => t.uses === 0).map((t) => t.name),
    singletons: tags.filter((t) => t.uses === 1).map((t) => t.name),
    namespaces: Array.from(new Set(tags.map((t) => t.namespace).filter(Boolean))).sort(),
  });
}

// POST /api/v1/projects/:slug/tags — register a project-scoped tag.
async function createProjectTag(req, res, { slug }) {
  await requireProject(slug);
  const body = await readBody(req);
  const errs = new FieldErrors();
  const name = validateTagName(errs, body.name);
  const description = optionalString(errs, body, 'description', { max: 500 });
  errs.throwIfAny();

  const tag = await withProject(slug, async ({ data, save }) => {
    checkIfMatch(req, data);
    if ((await vocabularyFor(data)).has(tagKey(name))) {
      throw new ApiError(409, 'tag_exists', 'tag "' + name + '" is already available to this project');
    }
    const created = description ? { name, description } : { name };
    data.tags.push(created);
    data.tags.sort((a, b) => a.name.localeCompare(b.name));
    save();
    return created;
  });
  sendJson(res, 201, Object.assign({ scope: 'project', uses: 0 }, tag), {
    Location: API_BASE + '/projects/' + slug + '/tags/' + encodeURIComponent(tag.name),
  });
}

// DELETE /api/v1/projects/:slug/tags/:name[?force=true]
async function deleteProjectTag(req, res, { slug, name }) {
  await requireProject(slug);
  const force = getQuery(req).get('force') === 'true';
  const out = await withProject(slug, async ({ data, save }) => {
    checkIfMatch(req, data);
    const idx = (data.tags || []).findIndex((t) => tagKey(t.name) === tagKey(name));
    if (idx === -1) {
      const global = (await loadGlobalTags()).some((t) => tagKey(t.name) === tagKey(name));
      throw notFound(global
        ? 'tag "' + name + '" is global, not project-scoped; delete it at /api/v1/tags/' + name
        : 'no such project tag: ' + name);
    }
    const users = data.tasks.filter((t) => t.tags.some((x) => tagKey(x) === tagKey(name))).map((t) => t.id);
    if (users.length && !force) {
      throw new ApiError(409, 'still_referenced',
        'tag "' + name + '" is still used by ' + users.length + ' task(s): ' + users.join(', ') +
        '. Re-send with ?force=true to remove it from them and delete it.');
    }
    for (const t of data.tasks) t.tags = t.tags.filter((x) => tagKey(x) !== tagKey(name));
    data.tags.splice(idx, 1);
    save();
    return { deleted: name, scope: 'project', untagged: users.length, tasks: users };
  });
  if (!force) { res.writeHead(204); return res.end(); }
  sendJson(res, 200, out);
}

// GET /api/v1/projects/:slug/export?format=markdown|tasks.csv|risks.csv
async function exportProject(req, res, { slug }) {
  await requireProject(slug);
  const format = getQuery(req).get('format') || 'markdown';
  const data = await loadProject(slug);
  if (format === 'markdown' || format === 'md') {
    return sendText(res, 200, renderTrackerMd(data), 'text/markdown; charset=utf-8');
  }
  if (format === 'tasks.csv') return sendText(res, 200, renderTasksCsv(data), 'text/csv; charset=utf-8');
  if (format === 'risks.csv') return sendText(res, 200, renderRisksCsv(data), 'text/csv; charset=utf-8');
  throw badRequest('invalid_format', 'format must be one of: markdown, tasks.csv, risks.csv');
}

// Server-local calendar date as YYYY-MM-DD. Deliberately local, not UTC: "due
// today" has to mean today where the operator is, and the container sets TZ.
function todayISO(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return now.getFullYear() + '-' + p(now.getMonth() + 1) + '-' + p(now.getDate());
}

function addDaysISO(iso, days) {
  const d = new Date(iso + 'T00:00:00');
  d.setDate(d.getDate() + days);
  return todayISO(d);
}

const OPEN_STATUSES = ['todo', 'in_progress', 'blocked'];

// GET /api/v1/overview[?horizonDays=7&limit=10]
//
// Cross-project rollup for the home dashboard. Exists so the dashboard is ONE
// request instead of one per project: the client would otherwise have to fetch
// every project's full document just to find what is overdue, and the
// date/sort logic would be duplicated in the browser.
async function getOverview(req, res) {
  const q = getQuery(req);
  const horizonDays = Math.max(0, Math.min(365, Number(q.get('horizonDays')) || 7));
  const limit = Math.max(1, Math.min(100, Number(q.get('limit')) || 10));

  const today = todayISO();
  const horizon = addDaysISO(today, horizonDays);
  let registry = await loadRegistry();
  if (await authLayer.enforceMembership()) {
    registry = await access.filterProjectsForUser(req.user, registry);
  }

  const projects = [];
  const overdue = [];
  const dueSoon = [];
  const blocked = [];
  const risks = [];
  const totals = {
    projects: registry.length,
    archived: 0,
    tasks: 0, done: 0, open: 0,
    blocked: 0, overdue: 0, dueSoon: 0, openRisks: 0,
  };

  for (const entry of registry) {
    if (entry.archived) totals.archived += 1;
    let data;
    try {
      data = await loadProject(entry.slug);
    } catch (e) {
      // A corrupt or missing document must not take the whole dashboard down.
      projects.push(Object.assign({}, entry, { unreadable: true, total: 0, done: 0, open: 0, openRisks: 0 }));
      continue;
    }

    const ref = (t) => ({ project: entry.name, slug: entry.slug, color: entry.color, id: t.id });
    const byStatus = {};
    for (const s of STATUSES) byStatus[s] = 0;

    let pOverdue = 0, pDueSoon = 0;
    for (const t of data.tasks) {
      if (byStatus[t.status] != null) byStatus[t.status] += 1;
      const isOpen = OPEN_STATUSES.includes(t.status);
      if (!isOpen) continue;
      if (t.status === 'blocked') {
        blocked.push(Object.assign(ref(t), { title: t.title, owner: t.owner, due: t.due || '' }));
      }
      if (!t.due) continue;
      // String compare is safe and cheap: both sides are zero-padded ISO dates.
      if (t.due < today) {
        pOverdue += 1;
        overdue.push(Object.assign(ref(t), { title: t.title, due: t.due, priority: t.priority, owner: t.owner, status: t.status }));
      } else if (t.due <= horizon) {
        pDueSoon += 1;
        dueSoon.push(Object.assign(ref(t), { title: t.title, due: t.due, priority: t.priority, owner: t.owner, status: t.status }));
      }
    }

    for (const r of data.risks) {
      if (r.status === 'closed') continue;
      risks.push({ project: entry.name, slug: entry.slug, color: entry.color, id: r.id, risk: r.risk, impact: r.impact, status: r.status });
    }

    const done = byStatus.done || 0;
    const open = data.tasks.filter((t) => OPEN_STATUSES.includes(t.status)).length;
    const openRisks = data.risks.filter((r) => r.status !== 'closed').length;

    totals.tasks += data.tasks.length;
    totals.done += done;
    totals.open += open;
    totals.blocked += byStatus.blocked || 0;
    totals.overdue += pOverdue;
    totals.dueSoon += pDueSoon;
    totals.openRisks += openRisks;

    projects.push(Object.assign({}, entry, {
      total: data.tasks.length,
      done, open, openRisks,
      blocked: byStatus.blocked || 0,
      overdue: pOverdue,
      dueSoon: pDueSoon,
      byStatus,
      updatedAt: data.meta.updatedAt || null,
    }));
  }

  // Soonest first for dated lists; highest impact first for risks.
  const byDue = (a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0);
  overdue.sort(byDue);
  dueSoon.sort(byDue);
  const impactRank = { high: 0, medium: 1, low: 2 };
  risks.sort((a, b) => (impactRank[a.impact] ?? 3) - (impactRank[b.impact] ?? 3));
  projects.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

  // Lists are capped; `total` on each says how many there really are so the UI
  // can say "showing 10 of 23" rather than silently truncating.
  const cap = (arr) => ({ total: arr.length, items: arr.slice(0, limit) });

  sendJson(res, 200, {
    generatedAt: new Date().toISOString(),
    today,
    horizonDays,
    totals,
    projects,
    attention: {
      overdue: cap(overdue),
      dueSoon: cap(dueSoon),
      blocked: cap(blocked),
      risks: cap(risks),
    },
  });
}


// GET /api/v1/people — the assignee roster, with how many tasks each holds.
async function listPeople(req, res) {
  const counts = new Map();
  for (const p of await loadRegistry()) {
    let data;
    try { data = await loadProject(p.slug); } catch (e) { continue; }
    for (const t of data.tasks) {
      for (const part of splitOwner(t.owner)) {
        const k = personKey(part);
        counts.set(k, (counts.get(k) || 0) + 1);
      }
    }
  }
  const people = (await loadAssignablePeople())
    .map((x) => ({ ...x, tasks: counts.get(personKey(x.name)) || 0 }))
    .sort((a, b) => b.tasks - a.tasks || a.name.localeCompare(b.name));
  sendJson(res, 200, { people, total: people.length });
}

// POST /api/v1/people
async function createPerson(req, res) {
  const body = await readBody(req);
  const errs = new FieldErrors();
  const name = String(body.name == null ? '' : body.name).trim();
  if (!name) errs.add('name', 'is required');
  else if (name.length > MAX_PERSON_NAME) errs.add('name', 'must be at most ' + MAX_PERSON_NAME + ' characters');
  // Check the separator first: "+" also fails the charset rule, and the generic
  // message would bury the actual reason.
  else if (name.includes('+')) errs.add('name', 'may not contain "+", which separates multiple assignees');
  else if (!PERSON_NAME_RE.test(name)) errs.add('name', 'may contain only letters, digits, spaces, dots, hyphens and underscores');
  const description = optionalString(errs, body, 'description', { max: 200 });
  errs.throwIfAny();

  const person = await withLock('::people', async () => {
    const list = await loadPeople();
    if ((await loadAssignablePeople()).some((x) => personKey(x.name) === personKey(name))) {
      throw new ApiError(409, 'person_exists', '"' + name + '" is already in the roster');
    }
    const created = description ? { name, description } : { name };
    list.push(created);
    list.sort((a, b) => a.name.localeCompare(b.name));
    await savePeople(list);
    return created;
  });
  sendJson(res, 201, Object.assign({ tasks: 0 }, person),
    { Location: API_BASE + '/people/' + encodeURIComponent(person.name) });
}

// DELETE /api/v1/people/:name[?force=true]
//
// Refused while anyone is still assigned. force unassigns them first --
// removing just their name from each owner string, so a co-assignee survives.
async function deletePerson(req, res, { name }) {
  const force = getQuery(req).get('force') === 'true';
  const out = await withLock('::people', async () => {
    const account = (await loadAssignablePeople()).find((x) =>
      x.source === 'user' && personKey(x.name) === personKey(name));
    if (account) {
      throw new ApiError(409, 'user_assignee',
        '"' + account.name + '" is linked to login account "' + account.username +
        '" and remains assignable while that account exists');
    }
    const list = await loadPeople();
    const idx = list.findIndex((x) => personKey(x.name) === personKey(name));
    if (idx === -1) throw notFound('no such person: ' + name);
    const held = [];
    for (const p of await loadRegistry()) {
      let data;
      try { data = await loadProject(p.slug); } catch (e) { continue; }
      for (const t of data.tasks) {
        if (splitOwner(t.owner).some((x) => personKey(x) === personKey(name))) held.push(p.slug + '/' + t.id);
      }
    }
    if (held.length && !force) {
      throw new ApiError(409, 'still_referenced',
        '"' + name + '" is still assigned to ' + held.length + ' task(s): ' +
        held.slice(0, 10).join(', ') + (held.length > 10 ? ', …' : '') +
        '. Reassign them, or re-send with ?force=true to unassign them and remove the person.');
    }
    let unassigned = 0;
    if (force) {
      for (const p of await loadRegistry()) {
        let data;
        try { data = await loadProject(p.slug); } catch (e) { continue; }
        let dirty = false;
        for (const t of data.tasks) {
          const rest = splitOwner(t.owner).filter((x) => personKey(x) !== personKey(name));
          if (rest.length !== splitOwner(t.owner).length) {
            t.owner = rest.join(OWNER_SEP);   // a co-assignee survives
            dirty = true; unassigned += 1;
          }
        }
        if (dirty) await persistProject(p.slug, data);
      }
    }
    list.splice(idx, 1);
    await savePeople(list);
    return { removed: name, unassigned };
  });
  if (!force) { res.writeHead(204); return res.end(); }
  sendJson(res, 200, out);
}

// GET /api/v1/meta — enums and limits, so a client never hardcodes them.
async function getMeta(req, res) {
  sendJson(res, 200, {
    name: 'project-tracker',
    version: VERSION,
    apiVersion: 'v1',
    authRequired: await authLayer.authRequired(API_TOKEN),
    multiUser: await authLayer.multiUserEnabled(),
    setupAvailable: (await auth.countUsers()) === 0,
    taskStatuses: STATUSES,
    taskPriorities: PRIORITIES,
    riskImpacts: RISK_IMPACTS,
    riskStatuses: RISK_STATUSES,
    groupStatuses: GROUP_STATUSES,
    projectRoles: access.PROJECT_ROLES,
    classificationLevels: CLASSIFICATION_LEVELS.map((l) => l.id),
    people: (await loadAssignablePeople()).map((p) => p.name),
    limits: { maxBodyBytes: MAX_BODY_BYTES, maxTagsPerTask: MAX_TAGS_PER_TASK },
  });
}

// ---------------------------------------------------------------------------
// Routing table
// ---------------------------------------------------------------------------

const COLLECTION_NAMES = Object.keys(COLLECTIONS).join('|');

const ROUTES = [
  { re: /^\/meta$/,                                  GET: getMeta },
  { re: /^\/auth\/providers$/,                       GET: authLayer.handlers.getProviders },
  { re: /^\/auth\/setup$/,                           POST: authLayer.handlers.setup },
  { re: /^\/auth\/login$/,                           POST: authLayer.handlers.login },
  { re: /^\/auth\/logout$/,                          POST: authLayer.handlers.logout },
  { re: /^\/auth\/me$/,                              GET: authLayer.handlers.me },
  { re: /^\/auth\/oidc\/start$/,                     GET: authLayer.handlers.oidcStart },
  { re: /^\/auth\/oidc\/callback$/,                  GET: authLayer.handlers.oidcCallback },
  { re: /^\/users$/,                                 GET: authLayer.handlers.listUsers, POST: authLayer.handlers.createUserHandler },
  { re: /^\/users\/([^/]+)$/,                        params: ['id'],
    PATCH: authLayer.handlers.updateUserHandler, DELETE: authLayer.handlers.deleteUserHandler },
  { re: /^\/overview$/,                              GET: getOverview },
  { re: /^\/settings$/,                              GET: getSettings, PATCH: updateSettings },
  { re: /^\/people$/,                                GET: listPeople, POST: createPerson },
  { re: /^\/people\/([^/]+)$/,                        params: ['name'], DELETE: deletePerson },
  { re: /^\/tags$/,                                  GET: listGlobalTags, POST: createGlobalTag },
  { re: /^\/tags\/([^/]+)$/,                          params: ['name'], PATCH: updateGlobalTag, DELETE: deleteGlobalTag },
  { re: /^\/projects$/,                              GET: listProjects, POST: createProject },
  { re: /^\/projects\/([^/]+)$/,                     params: ['slug'],
    GET: getProject, PATCH: updateProject, DELETE: deleteProject },
  { re: /^\/projects\/([^/]+)\/members$/,            params: ['slug'],
    GET: authLayer.handlers.listMembers, POST: authLayer.handlers.addMember },
  { re: /^\/projects\/([^/]+)\/members\/([^/]+)$/,   params: ['slug', 'userId'],
    PATCH: authLayer.handlers.updateMember, DELETE: authLayer.handlers.removeMemberHandler },
  { re: /^\/projects\/([^/]+)\/state$/,              params: ['slug'], GET: getState },
  { re: /^\/projects\/([^/]+)\/tags$/,               params: ['slug'], GET: listTags, POST: createProjectTag },
  { re: /^\/projects\/([^/]+)\/tags\/([^/]+)$/,       params: ['slug', 'name'], PATCH: updateProjectTag, DELETE: deleteProjectTag },
  { re: /^\/projects\/([^/]+)\/export$/,             params: ['slug'], GET: exportProject },
  { re: new RegExp('^/projects/([^/]+)/(' + COLLECTION_NAMES + ')$'), params: ['slug', 'collection'],
    GET: listItems, POST: createItem },
  { re: /^\/projects\/([^/]+)\/tasks\/([^/]+)\/transfer$/, params: ['slug', 'id'], POST: transferTask },
  { re: /^\/projects\/([^/]+)\/(workstreams|milestones)\/([^/]+)\/complete$/,
    params: ['slug', 'collection', 'id'], POST: completeGroup },
  { re: new RegExp('^/projects/([^/]+)/(' + COLLECTION_NAMES + ')/([^/]+)$'), params: ['slug', 'collection', 'id'],
    GET: getItem, PATCH: updateItem, DELETE: deleteItem },
];

async function handleApi(req, res, pathname) {
  const rel = pathname.slice(API_BASE.length) || '/';
  for (const route of ROUTES) {
    const m = route.re.exec(rel);
    if (!m) continue;
    const params = {};
    (route.params || []).forEach((name, i) => {
      params[name] = decodeURIComponent(m[i + 1]);
    });
    if (params.id != null && !ID_RE.test(params.id)) {
      throw badRequest('invalid_id', 'id must match ' + ID_RE.source);
    }
    const handler = route[req.method];
    if (!handler) {
      const allowed = ['GET', 'POST', 'PATCH', 'DELETE'].filter((mm) => route[mm]);
      throw methodNotAllowed(allowed);
    }

    // Project ACL for collection routes (member routes enforce their own).
    if (params.slug && await authLayer.enforceMembership() && !/\/members/.test(rel)) {
      let minRole = 'viewer';
      if (req.method !== 'GET') {
        const isProjectMeta = !params.collection && !params.id && !params.name &&
          (req.method === 'PATCH' || req.method === 'DELETE');
        minRole = isProjectMeta ? 'owner' : 'editor';
      }
      await requireProjectAccess(req, params.slug, minRole);
    }
    // Instance-wide vocabulary: admins only once multi-user is on.
    // Accent in /settings is per-user; classification still requires admin
    // inside updateSettings.
    if (await authLayer.enforceMembership() && req.method !== 'GET' &&
        /^\/(tags|people)(\/|$)/.test(rel)) {
      authLayer.requireAdmin(req);
    }
    // Creating a project requires a signed-in user in multi-user mode.
    if (await authLayer.enforceMembership() && rel === '/projects' && req.method === 'POST') {
      authLayer.requireUser(req);
    }

    return handler(req, res, params);
  }
  throw notFound('no such endpoint: ' + req.method + ' ' + pathname);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

async function requestHandler(req, res) {
  const started = process.hrtime.bigint();
  const pathname = (req.url || '/').split('?')[0];
  // Compatibility callback for OIDC clients provisioned before the versioned
  // API route was finalized. Keep the query string on req.url; the callback
  // handler reads code/state from it.
  const routedPathname = pathname === '/auth/callback'
    ? API_BASE + '/auth/oidc/callback'
    : pathname;

  if (LOG_REQUESTS && pathname !== '/healthz') {
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      console.log(`${req.method} ${pathname} -> ${res.statusCode} ${ms.toFixed(1)}ms`);
    });
  }

  const cors = corsHeaders();
  for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
  if (req.method === 'OPTIONS' && CORS_ORIGIN) {
    res.writeHead(204);
    return res.end();
  }

  // Liveness only: deliberately does not read or parse any project data, so a
  // corrupt document can't make the container look dead.
  if (pathname === '/healthz') {
    return sendJson(res, 200, { status: 'ok', version: VERSION, uptime: Math.round(process.uptime()) });
  }

  if (pathname === '/openapi.yaml') {
    return fs.readFile(OPENAPI_FILE, (err, buf) => {
      if (err) return sendText(res, 404, 'Not found', 'text/plain; charset=utf-8');
      res.writeHead(200, {
        'Content-Type': MIME['.yaml'],
        'Content-Length': buf.length,
        'Cache-Control': 'no-cache',
      });
      res.end(buf);
    });
  }

  if (routedPathname === API_BASE || routedPathname.startsWith(API_BASE + '/')) {
    Promise.resolve()
      .then(() => checkAuth(req, routedPathname))
      .then(() => handleApi(req, res, routedPathname))
      .catch((err) => sendError(res, err));
    return;
  }

  // Client-routed views. The UI is one document: "/" is the dashboard,
  // "/admin" is settings, "/docs" is the handbook, "/login" is auth, and
  // "/p/<slug>" is a sortie. Only these shapes fall back to index.html --
  // a blanket SPA catch-all would turn every typo and every missing asset into
  // a 200 page, which hides real 404s.
  if (pathname === '/' || pathname === '/admin' || pathname === '/admin/' ||
      pathname === '/docs' || pathname === '/docs/' ||
      pathname === '/login' || pathname === '/login/' ||
      /^\/p\/[a-z0-9-]+\/?$/.test(pathname)) {
    req.url = '/index.html';
    return serveStatic(req, res);
  }

  // The unversioned surface is gone; say so instead of returning a bare 404.
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return sendError(res, new ApiError(404, 'unversioned_api_removed',
      'the unversioned /api/* surface was replaced by ' + API_BASE +
      '; see /openapi.yaml or docs/api.md'));
  }

  serveStatic(req, res);
}
let initialized = false;

/**
 * Idempotent bootstrap without binding a network port. Deployment adapters
 * call this once per process before forwarding requests.
 */
async function init() {
  if (initialized) return;
  await storage.ensureReady();
  await openDb(DATA_DIR);
  await migrateLegacyIfNeeded();
  await seedTagRegistriesIfNeeded();
  await seedPeopleIfNeeded();
  try {
    await authLayer.bootstrapFromEnv(process.env);
  } catch (e) {
    console.error('[auth] bootstrap failed: ' + e.message);
    throw e;
  }
  if (storage.BACKEND === 'fs') {
    try {
      const registry = await loadRegistry();
      for (const p of registry) {
        try {
          writeExportsFor(p.slug, await loadProject(p.slug));
        } catch (e) {
          console.error('[export] initial write failed for ' + p.slug + ': ' + e.message);
        }
      }
    } catch (e) {
      console.error('[export] initial pass failed: ' + e.message);
    }
  }
  initialized = true;
}

const server = http.createServer(requestHandler);

if (require.main === module) {
  init().then(() => {
    server.listen(PORT, HOST, async () => {
      const mode = await authLayer.authRequired(API_TOKEN)
        ? (await authLayer.multiUserEnabled() ? 'multi-user' : 'bearer token')
        : 'open';
      console.log('Project tracker ' + VERSION + ' listening on http://' + HOST + ':' + PORT);
      console.log('API base: ' + API_BASE + '   auth: ' + mode);
      console.log('Projects directory: ' + PROJECTS_DIR);
      console.log('Auth database: ' + path.join(DATA_DIR, 'tracker.db'));
    });
  }).catch((e) => {
    console.error('[startup] init failed:', e);
    process.exit(1);
  });
}

module.exports = { server, requestHandler, init, migrateLegacyIfNeeded, closeDb, authLayer };
