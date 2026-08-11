'use strict';

/**
 * Deployment-neutral async document-store contract.
 *
 * The personal/container distribution defaults to the bundled filesystem
 * adapter. A downstream deployment can inject another adapter with
 * SORTIE_DOCUMENT_STORE (an absolute path or a path relative to the app root)
 * without changing application code.
 *
 * API:
 *   getDoc(key)                        → { doc, version } | null
 *   putDoc(key, doc, {expectedVersion}) → { version }
 *   listKeys(prefix)                   → string[]
 *   delDoc(key)                        → void
 *   ensureReady()                      → void  (idempotent init)
 */

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Shared path constants (used by fs backend and exported for server.js)
// ---------------------------------------------------------------------------

const ROOT = path.join(__dirname, '..');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT, 'data');

const PROJECTS_DIR = path.join(DATA_DIR, 'projects');

const EXPORTS_DIR = process.env.EXPORTS_DIR
  ? path.resolve(process.env.EXPORTS_DIR)
  : path.join(ROOT, 'exports');

// ---------------------------------------------------------------------------
// fs backend
// ---------------------------------------------------------------------------

function keyToPath(key) {
  if (key === 'registry') return path.join(DATA_DIR, 'registry.json');
  if (key === 'tags')     return path.join(DATA_DIR, 'tags.json');
  if (key === 'people')   return path.join(DATA_DIR, 'people.json');
  if (key === 'settings') return path.join(DATA_DIR, 'settings.json');
  if (key.startsWith('project:')) {
    const slug = key.slice('project:'.length);
    // Basic safety: no path traversal
    if (!slug || slug.includes('/') || slug.includes('..')) {
      throw new Error('invalid project key: ' + key);
    }
    return path.join(PROJECTS_DIR, slug + '.json');
  }
  throw new Error('unknown storage key: ' + key);
}

function hashDoc(doc) {
  return crypto.createHash('sha256').update(JSON.stringify(doc)).digest('hex').slice(0, 16);
}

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

const fsBackend = {
  async ensureReady() {
    fs.mkdirSync(PROJECTS_DIR, { recursive: true });
    fs.mkdirSync(EXPORTS_DIR,  { recursive: true });
  },

  async getDoc(key) {
    let file;
    try { file = keyToPath(key); } catch (e) { throw e; }
    if (!fs.existsSync(file)) return null;
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error('storage file corrupted (' + key + '): ' + e.message);
    }
    return { doc, version: hashDoc(doc) };
  },

  async putDoc(key, doc /*, {expectedVersion} ignored on fs – withLock guards */) {
    const file = keyToPath(key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify(doc, null, 2) + '\n');
    return { version: hashDoc(doc) };
  },

  async listKeys(prefix) {
    if (prefix === 'project:') {
      if (!fs.existsSync(PROJECTS_DIR)) return [];
      return fs.readdirSync(PROJECTS_DIR)
        .filter((f) => f.endsWith('.json'))
        .map((f) => 'project:' + f.slice(0, -5));
    }
    throw new Error('listKeys not implemented for prefix: ' + prefix);
  },

  async delDoc(key) {
    const file = keyToPath(key);
    try { fs.unlinkSync(file); } catch (e) { /* already gone */ }
  },
};

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

function loadBackend() {
  const configured = process.env.SORTIE_DOCUMENT_STORE;
  if (!configured) return fsBackend;
  const modulePath = path.isAbsolute(configured) ? configured : path.resolve(ROOT, configured);
  const injected = require(modulePath);
  for (const method of ['ensureReady', 'getDoc', 'putDoc', 'listKeys', 'delDoc']) {
    if (!injected || typeof injected[method] !== 'function') {
      throw new Error('document store adapter is missing ' + method + '(): ' + modulePath);
    }
  }
  return injected;
}

const backend = loadBackend();
const BACKEND = backend.BACKEND || (backend === fsBackend ? 'fs' : 'custom');

module.exports = {
  BACKEND,
  DATA_DIR,
  PROJECTS_DIR,
  EXPORTS_DIR,
  getDoc:      (key, ...a) => backend.getDoc(key, ...a),
  putDoc:      (key, doc, opts) => backend.putDoc(key, doc, opts),
  listKeys:    (prefix) => backend.listKeys(prefix),
  delDoc:      (key) => backend.delDoc(key),
  ensureReady: () => backend.ensureReady(),
};
