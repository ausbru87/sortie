'use strict';

// Zero-dependency multi-project tracker server.
// Uses only Node built-ins. Each project's data lives in its own file under
// data/projects/<slug>.json; data/registry.json lists all known projects.

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const PROJECTS_DIR = path.join(DATA_DIR, 'projects');
const EXPORTS_DIR = path.join(ROOT, 'exports');
const REGISTRY_FILE = path.join(DATA_DIR, 'registry.json');
const LEGACY_DATA_FILE = path.join(DATA_DIR, 'project.json'); // pre-multi-project format, read once for migration
const PORT = process.env.PORT ? Number(process.env.PORT) : 4173;
const HOST = process.env.HOST || '0.0.0.0';

const STATUSES = ['todo', 'in_progress', 'blocked', 'done', 'cancelled'];
const PRIORITIES = ['low', 'medium', 'high'];
const DEFAULT_COLOR = '#7511e2';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const STATUS_LABEL = {
  todo: 'To do',
  in_progress: 'In progress',
  blocked: 'Blocked',
  done: 'Done',
  cancelled: 'Cancelled',
};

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

let subtaskSeq = 0;
function nextSubtaskId() {
  subtaskSeq += 1;
  return 'ST' + Date.now().toString(36) + subtaskSeq.toString(36);
}

// Normalize a subtasks input into an array of { id, text, done }.
function sanitizeSubtasks(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const raw of input) {
    if (!raw) continue;
    const text = String(raw.text == null ? '' : raw.text).trim();
    if (!text) continue;
    out.push({
      id: raw.id ? String(raw.id) : nextSubtaskId(),
      text,
      done: !!raw.done,
    });
  }
  return out;
}

function nextId(items, prefix) {
  let max = 0;
  for (const it of items) {
    const m = /(\d+)$/.exec(String(it.id || ''));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return prefix + (max + 1);
}

// ---------------------------------------------------------------------------
// Markdown / CSV export rendering (unchanged shape, operates on one project)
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
function writeExportsFor(slug, data) {
  const dir = path.join(EXPORTS_DIR, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'TRACKER.md'), renderTrackerMd(data));
  fs.writeFileSync(path.join(dir, 'tasks.csv'), renderTasksCsv(data));
  fs.writeFileSync(path.join(dir, 'risks.csv'), renderRisksCsv(data));
}

// ---------------------------------------------------------------------------
// Registry + per-project data access
// ---------------------------------------------------------------------------

function ensureDirs() {
  fs.mkdirSync(PROJECTS_DIR, { recursive: true });
  fs.mkdirSync(EXPORTS_DIR, { recursive: true });
}

function loadRegistry() {
  if (!fs.existsSync(REGISTRY_FILE)) return [];
  return JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
}

function saveRegistrySync(list) {
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify(list, null, 2) + '\n');
}

function projectFile(slug) {
  return path.join(PROJECTS_DIR, slug + '.json');
}

function loadProjectData(slug) {
  return JSON.parse(fs.readFileSync(projectFile(slug), 'utf8'));
}

// One write queue per project slug so concurrent requests to the same
// project never interleave, while different projects can save independently.
const writeChains = new Map();

function saveProjectData(slug, data) {
  data.meta = data.meta || {};
  data.meta.updatedAt = new Date().toISOString();
  const payload = JSON.stringify(data, null, 2) + '\n';
  const file = projectFile(slug);
  const prior = writeChains.get(slug) || Promise.resolve();
  const chain = prior.then(
    () =>
      new Promise((resolve, reject) => {
        const tmp = file + '.' + process.pid + '.tmp';
        fs.writeFile(tmp, payload, (err) => {
          if (err) return reject(err);
          fs.rename(tmp, file, (err2) => {
            if (err2) return reject(err2);
            try {
              writeExportsFor(slug, data);
            } catch (e) {
              console.error('export write failed for ' + slug + ':', e.message);
            }
            resolve();
          });
        });
      })
  );
  writeChains.set(slug, chain);
  return chain;
}

function emptyProjectData(title) {
  return {
    meta: { title, subtitle: '', environment: '', updatedAt: new Date().toISOString() },
    workstreams: [],
    milestones: [],
    tasks: [],
    risks: [],
  };
}

function projectStats(slug) {
  try {
    const data = loadProjectData(slug);
    const tasks = data.tasks || [];
    return {
      total: tasks.length,
      done: tasks.filter((t) => t.status === 'done').length,
      openRisks: (data.risks || []).filter((r) => r.status !== 'closed').length,
      updatedAt: data.meta && data.meta.updatedAt,
    };
  } catch (e) {
    return { total: 0, done: 0, openRisks: 0, updatedAt: null };
  }
}

// One-time migration: fold a pre-existing single-project data/project.json
// into the new data/projects/<slug>.json + data/registry.json layout.
function migrateLegacyIfNeeded() {
  ensureDirs();
  if (fs.existsSync(REGISTRY_FILE)) return;
  const registry = [];
  if (fs.existsSync(LEGACY_DATA_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(LEGACY_DATA_FILE, 'utf8'));
      const title = (raw.meta && raw.meta.title) || 'Project';
      const slug = slugify(title);
      fs.writeFileSync(projectFile(slug), JSON.stringify(raw, null, 2) + '\n');
      registry.push({
        slug,
        name: title,
        color: DEFAULT_COLOR,
        createdAt: new Date().toISOString(),
        archived: false,
      });
      writeExportsFor(slug, raw);
      console.log('Migrated legacy data/project.json into project "' + slug + '"');
    } catch (e) {
      console.error('legacy migration failed:', e.message);
    }
  }
  saveRegistrySync(registry);
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1e6) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(urlPath));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

function validateTask(input, existing) {
  const t = Object.assign({}, existing || {}, input);
  if (!t.title || String(t.title).trim() === '') {
    return { error: 'title is required' };
  }
  if (t.status && !STATUSES.includes(t.status)) {
    return { error: 'status must be one of ' + STATUSES.join(', ') };
  }
  if (t.priority && !PRIORITIES.includes(t.priority)) {
    return { error: 'priority must be one of ' + PRIORITIES.join(', ') };
  }
  if (t.status === 'cancelled') {
    const reason = String(t.cancelledReason == null ? '' : t.cancelledReason).trim();
    if (!reason) {
      return { error: 'cancelled tasks require a reason (cancelledReason)' };
    }
    t.cancelledReason = reason;
  } else {
    // Preserve a prior reason if the task was cancelled before, but clear it
    // once the task moves back to an active status.
    delete t.cancelledReason;
  }
  t.tags = sanitizeTags(t.tags);
  t.subtasks = sanitizeSubtasks(t.subtasks);
  return { value: t };
}

// ---------------------------------------------------------------------------
// /api/projects (collection) and /api/projects/:slug (registry entry)
// ---------------------------------------------------------------------------

async function handleProjectsCollection(req, res) {
  const registry = loadRegistry();

  if (req.method === 'GET') {
    const withStats = registry.map((p) => Object.assign({}, p, projectStats(p.slug)));
    return sendJson(res, 200, withStats);
  }

  if (req.method === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    if (!name) return sendJson(res, 400, { error: 'name is required' });

    const base = slugify(name);
    const existingSlugs = new Set(registry.map((p) => p.slug));
    let slug = base;
    let i = 2;
    while (existingSlugs.has(slug)) {
      slug = base + '-' + i;
      i += 1;
    }

    let data = emptyProjectData(name);
    if (body.cloneFrom) {
      try {
        const source = loadProjectData(body.cloneFrom);
        data.workstreams = JSON.parse(JSON.stringify(source.workstreams || []));
        data.milestones = JSON.parse(JSON.stringify(source.milestones || []));
      } catch (e) {
        // Source project missing/unreadable: fall back to a blank project.
      }
    }

    fs.writeFileSync(projectFile(slug), JSON.stringify(data, null, 2) + '\n');
    const entry = {
      slug,
      name,
      color: body.color || DEFAULT_COLOR,
      createdAt: new Date().toISOString(),
      archived: false,
    };
    registry.push(entry);
    saveRegistrySync(registry);
    try {
      writeExportsFor(slug, data);
    } catch (e) {
      console.error('export write failed for ' + slug + ':', e.message);
    }
    return sendJson(res, 201, Object.assign({}, entry, projectStats(slug)));
  }

  return sendJson(res, 404, { error: 'unknown endpoint' });
}

async function handleProjectItem(req, res, slug) {
  const registry = loadRegistry();
  const idx = registry.findIndex((p) => p.slug === slug);
  if (idx === -1) return sendJson(res, 404, { error: 'project not found' });

  if (req.method === 'GET') {
    return sendJson(res, 200, Object.assign({}, registry[idx], projectStats(slug)));
  }
  if (req.method === 'PATCH' || req.method === 'PUT') {
    const body = await readBody(req);
    const entry = registry[idx];
    if (body.name != null && String(body.name).trim()) entry.name = String(body.name).trim();
    if (body.color != null) entry.color = String(body.color);
    if (body.archived != null) entry.archived = !!body.archived;
    saveRegistrySync(registry);
    return sendJson(res, 200, Object.assign({}, entry, projectStats(slug)));
  }
  if (req.method === 'DELETE') {
    registry.splice(idx, 1);
    saveRegistrySync(registry);
    try {
      fs.unlinkSync(projectFile(slug));
    } catch (e) {
      // Already gone; nothing to clean up.
    }
    try {
      fs.rmSync(path.join(EXPORTS_DIR, slug), { recursive: true, force: true });
    } catch (e) {
      // Exports directory may not exist; ignore.
    }
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 404, { error: 'unknown endpoint' });
}

// ---------------------------------------------------------------------------
// /api/projects/:slug/:resource[/:id] — same task/risk/etc. handlers as
// before, now scoped to a single project's data file.
// ---------------------------------------------------------------------------

async function handleProjectResource(req, res, slug, resource, id) {
  const registry = loadRegistry();
  if (!registry.some((p) => p.slug === slug)) {
    return sendJson(res, 404, { error: 'project not found' });
  }

  let data;
  try {
    data = loadProjectData(slug);
  } catch (e) {
    return sendJson(res, 404, { error: 'project data missing' });
  }

  if (req.method === 'GET' && resource === 'state') {
    return sendJson(res, 200, data);
  }

  if (resource === 'tasks') {
    if (req.method === 'GET' && !id) return sendJson(res, 200, data.tasks);
    if (req.method === 'POST' && !id) {
      const body = await readBody(req);
      const check = validateTask(body, {
        status: 'todo',
        priority: 'medium',
        owner: 'TBD',
        notes: '',
        tags: [],
        subtasks: [],
      });
      if (check.error) return sendJson(res, 400, { error: check.error });
      const task = check.value;
      task.id = nextId(data.tasks, 'T');
      data.tasks.push(task);
      await saveProjectData(slug, data);
      return sendJson(res, 201, task);
    }
    if ((req.method === 'PATCH' || req.method === 'PUT') && id) {
      const idx = data.tasks.findIndex((t) => t.id === id);
      if (idx === -1) return sendJson(res, 404, { error: 'task not found' });
      const body = await readBody(req);
      const check = validateTask(body, data.tasks[idx]);
      if (check.error) return sendJson(res, 400, { error: check.error });
      check.value.id = id;
      data.tasks[idx] = check.value;
      await saveProjectData(slug, data);
      return sendJson(res, 200, data.tasks[idx]);
    }
    if (req.method === 'DELETE' && id) {
      const idx = data.tasks.findIndex((t) => t.id === id);
      if (idx === -1) return sendJson(res, 404, { error: 'task not found' });
      const [removed] = data.tasks.splice(idx, 1);
      await saveProjectData(slug, data);
      return sendJson(res, 200, removed);
    }
  }

  if (resource === 'risks') {
    if (req.method === 'GET' && !id) return sendJson(res, 200, data.risks);
    if (req.method === 'POST' && !id) {
      const body = await readBody(req);
      if (!body.risk || String(body.risk).trim() === '') {
        return sendJson(res, 400, { error: 'risk is required' });
      }
      const risk = {
        id: nextId(data.risks, 'R'),
        risk: body.risk,
        impact: body.impact || 'medium',
        mitigation: body.mitigation || '',
        status: body.status || 'open',
      };
      data.risks.push(risk);
      await saveProjectData(slug, data);
      return sendJson(res, 201, risk);
    }
    if ((req.method === 'PATCH' || req.method === 'PUT') && id) {
      const idx = data.risks.findIndex((r) => r.id === id);
      if (idx === -1) return sendJson(res, 404, { error: 'risk not found' });
      const body = await readBody(req);
      data.risks[idx] = Object.assign({}, data.risks[idx], body, { id });
      await saveProjectData(slug, data);
      return sendJson(res, 200, data.risks[idx]);
    }
    if (req.method === 'DELETE' && id) {
      const idx = data.risks.findIndex((r) => r.id === id);
      if (idx === -1) return sendJson(res, 404, { error: 'risk not found' });
      const [removed] = data.risks.splice(idx, 1);
      await saveProjectData(slug, data);
      return sendJson(res, 200, removed);
    }
  }

  if (resource === 'workstreams' && req.method === 'GET') {
    return sendJson(res, 200, data.workstreams);
  }
  if (resource === 'milestones' && req.method === 'GET') {
    return sendJson(res, 200, data.milestones);
  }
  if (resource === 'tags' && req.method === 'GET') {
    const set = new Set();
    (data.tasks || []).forEach((t) => (t.tags || []).forEach((tag) => set.add(tag)));
    return sendJson(res, 200, Array.from(set).sort((a, b) => a.localeCompare(b)));
  }

  return sendJson(res, 404, { error: 'unknown endpoint' });
}

// ---------------------------------------------------------------------------
// Top-level API router: /api/projects[/...]
// ---------------------------------------------------------------------------

async function handleApi(req, res, url) {
  const parts = url.split('?')[0].split('/').filter(Boolean); // ['api', 'projects', slug?, resource?, id?]

  if (parts[1] !== 'projects') {
    return sendJson(res, 404, { error: 'unknown endpoint' });
  }
  if (parts.length === 2) {
    return handleProjectsCollection(req, res);
  }
  const slug = parts[2];
  if (parts.length === 3) {
    return handleProjectItem(req, res, slug);
  }
  const resource = parts[3];
  const id = parts[4];
  return handleProjectResource(req, res, slug, resource, id);
}

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (url.startsWith('/api/')) {
    handleApi(req, res, url).catch((err) => {
      sendJson(res, 400, { error: err.message || 'bad request' });
    });
    return;
  }
  serveStatic(req, res);
});

server.listen(PORT, HOST, () => {
  migrateLegacyIfNeeded();
  try {
    loadRegistry().forEach((p) => writeExportsFor(p.slug, loadProjectData(p.slug)));
  } catch (e) {
    console.error('initial export write failed:', e.message);
  }
  console.log('Project tracker listening on http://' + HOST + ':' + PORT);
  console.log('Projects directory: ' + PROJECTS_DIR);
});
