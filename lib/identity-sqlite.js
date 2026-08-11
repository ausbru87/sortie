'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT NOT NULL, password_hash TEXT,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  accent TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS oidc_identities (
  provider TEXT NOT NULL, subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT, profile TEXT, linked_at TEXT NOT NULL,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS oidc_identities_user_id ON oidc_identities(user_id);
CREATE TABLE IF NOT EXISTS oidc_states (
  state TEXT PRIMARY KEY, verifier TEXT NOT NULL, nonce TEXT NOT NULL,
  redirect_to TEXT NOT NULL DEFAULT '/', created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_members (
  project_slug TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  created_at TEXT NOT NULL, PRIMARY KEY (project_slug, user_id)
);
CREATE INDEX IF NOT EXISTS project_members_user_id ON project_members(user_id);
`;

let database = null;

module.exports = {
  BACKEND: 'sqlite',
  async ensureReady({ dataDir }) {
    if (database) return;
    fs.mkdirSync(dataDir, { recursive: true });
    database = new DatabaseSync(path.join(dataDir, 'tracker.db'));
    database.exec(SCHEMA);
    // Additive migrations for existing DBs (CREATE TABLE IF NOT EXISTS is not enough).
    const cols = database.prepare('PRAGMA table_info(users)').all();
    if (!cols.some((c) => c.name === 'accent')) {
      database.exec('ALTER TABLE users ADD COLUMN accent TEXT');
    }
  },
  async all(sql, params = []) { return database.prepare(sql).all(...params); },
  async get(sql, params = []) { return database.prepare(sql).get(...params) || null; },
  async run(sql, params = []) {
    const result = database.prepare(sql).run(...params);
    return { changes: Number(result.changes || 0) };
  },
  async close() {
    if (database) database.close();
    database = null;
  },
};
