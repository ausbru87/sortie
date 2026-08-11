'use strict';

// Local username/password users and bearer sessions backed by SQLite.

const crypto = require('crypto');
const { getDb } = require('./db');

const USERNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,62}$/;
// Prototyping: short demo passwords (admin/admin) are intentional.
// Raise this before go-live.
const MIN_PASSWORD = 5;
const MAX_PASSWORD = 200;
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 1000 * 60 * 60 * 24 * 14); // 14d
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return prefix + '_' + crypto.randomBytes(12).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 64 * 1024 * 1024,
  });
  return [
    'scrypt',
    String(SCRYPT_N),
    String(SCRYPT_R),
    String(SCRYPT_P),
    salt.toString('base64url'),
    hash.toString('base64url'),
  ].join('$');
}

function verifyPassword(password, encoded) {
  if (!encoded || typeof encoded !== 'string') return false;
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = Buffer.from(parts[4], 'base64url');
  const want = Buffer.from(parts[5], 'base64url');
  let got;
  try {
    got = crypto.scryptSync(password, salt, want.length, {
      N, r, p, maxmem: 64 * 1024 * 1024,
    });
  } catch (_) {
    return false;
  }
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    accent: row.accent || null,
    hasPassword: Boolean(row.password_hash),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function countUsers() {
  const row = await getDb().get('SELECT COUNT(*) AS n FROM users');
  return row ? Number(row.n) : 0;
}

async function listUsers() {
  return (await getDb().all(
    'SELECT * FROM users ORDER BY username COLLATE NOCASE'
  )).map(publicUser);
}

async function getUserById(id) {
  return publicUser(await getDb().get('SELECT * FROM users WHERE id = ?', [id]));
}

async function getUserByUsername(username) {
  return getDb().get(
    'SELECT * FROM users WHERE username = ? COLLATE NOCASE'
  , [username]);
}

function validateUsername(username) {
  if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
    return 'must be 2–63 chars, start with alphanumeric, and use only letters, digits, ., _, -';
  }
  return null;
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    return 'must be at least ' + MIN_PASSWORD + ' characters';
  }
  if (password.length > MAX_PASSWORD) {
    return 'must be at most ' + MAX_PASSWORD + ' characters';
  }
  return null;
}

async function createUser({ username, password, displayName, role = 'member', allowNoPassword = false }) {
  const unameErr = validateUsername(username);
  if (unameErr) {
    const err = new Error(unameErr);
    err.code = 'invalid_username';
    throw err;
  }
  if (!allowNoPassword || password != null) {
    const pwErr = validatePassword(password);
    if (pwErr) {
      const err = new Error(pwErr);
      err.code = 'invalid_password';
      throw err;
    }
  }
  if (role !== 'admin' && role !== 'member') {
    const err = new Error('role must be admin or member');
    err.code = 'invalid_role';
    throw err;
  }
  if (await getUserByUsername(username)) {
    const err = new Error('username already taken');
    err.code = 'username_taken';
    throw err;
  }
  const ts = nowIso();
  const id = newId('usr');
  const dn = (displayName && String(displayName).trim()) || username;
  await getDb().run(`
    INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `, [id, username, dn, password != null ? hashPassword(password) : null, role, ts, ts]);
  return getUserById(id);
}

async function updateUser(id, patch) {
  const row = await getDb().get('SELECT * FROM users WHERE id = ?', [id]);
  if (!row) return null;
  let username = row.username;
  let displayName = row.display_name;
  let role = row.role;
  let passwordHash = row.password_hash;

  if (patch.username != null) {
    const unameErr = validateUsername(patch.username);
    if (unameErr) {
      const err = new Error(unameErr);
      err.code = 'invalid_username';
      throw err;
    }
    const other = await getUserByUsername(patch.username);
    if (other && other.id !== id) {
      const err = new Error('username already taken');
      err.code = 'username_taken';
      throw err;
    }
    username = patch.username;
  }
  if (patch.displayName != null) {
    displayName = String(patch.displayName).trim() || username;
  }
  if (patch.role != null) {
    if (patch.role !== 'admin' && patch.role !== 'member') {
      const err = new Error('role must be admin or member');
      err.code = 'invalid_role';
      throw err;
    }
    role = patch.role;
  }
  if (patch.password != null) {
    const pwErr = validatePassword(patch.password);
    if (pwErr) {
      const err = new Error(pwErr);
      err.code = 'invalid_password';
      throw err;
    }
    passwordHash = hashPassword(patch.password);
  }

  let accent = row.accent || null;
  if (Object.prototype.hasOwnProperty.call(patch, 'accent')) {
    if (patch.accent == null || patch.accent === '') accent = null;
    else accent = String(patch.accent);
  }

  const ts = nowIso();
  await getDb().run(`
    UPDATE users SET username = ?, display_name = ?, password_hash = ?, role = ?, accent = ?, updated_at = ?
    WHERE id = ?
  `, [username, displayName, passwordHash, role, accent, ts, id]);
  return getUserById(id);
}

async function setUserAccent(id, accent) {
  return updateUser(id, { accent });
}

async function deleteUser(id) {
  const info = await getDb().run('DELETE FROM users WHERE id = ?', [id]);
  return info.changes > 0;
}

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const ts = nowIso();
  const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await getDb().run(`
    INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?)
  `, [hashToken(token), userId, ts, expires, ts]);
  return { token, expiresAt: expires };
}

async function revokeSession(token) {
  if (!token) return false;
  const info = await getDb().run('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
  return info.changes > 0;
}

async function revokeAllSessionsForUser(userId) {
  await getDb().run('DELETE FROM sessions WHERE user_id = ?', [userId]);
}

async function purgeExpiredSessions() {
  await getDb().run('DELETE FROM sessions WHERE expires_at < ?', [nowIso()]);
  await getDb().run('DELETE FROM oidc_states WHERE expires_at < ?', [nowIso()]);
}

async function authenticatePassword(username, password) {
  const row = await getUserByUsername(username);
  if (!row || !row.password_hash) return null;
  if (!verifyPassword(password, row.password_hash)) return null;
  return publicUser(row);
}

async function resolveSession(token) {
  if (!token) return null;
  await purgeExpiredSessions();
  const row = await getDb().get(`
    SELECT u.* FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at >= ?
  `, [hashToken(token), nowIso()]);
  if (!row) return null;
  await getDb().run(
    'UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?'
  , [nowIso(), hashToken(token)]);
  return publicUser(row);
}

async function linkOidcIdentity(userId, { provider, subject, email, profile }) {
  const ts = nowIso();
  await getDb().run(`
    INSERT INTO oidc_identities (provider, subject, user_id, email, profile, linked_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider, subject) DO UPDATE SET
      user_id = excluded.user_id,
      email = excluded.email,
      profile = excluded.profile,
      linked_at = excluded.linked_at
  `, [provider, subject, userId, email || null, profile ? JSON.stringify(profile) : null, ts]);
}

async function findUserByOidc(provider, subject) {
  const row = await getDb().get(`
    SELECT u.* FROM oidc_identities o
    JOIN users u ON u.id = o.user_id
    WHERE o.provider = ? AND o.subject = ?
  `, [provider, subject]);
  return publicUser(row);
}

async function findUserByEmailLikeUsername(email) {
  if (!email || typeof email !== 'string') return null;
  const local = email.split('@')[0];
  if (!local) return null;
  return publicUser(await getUserByUsername(local));
}

module.exports = {
  USERNAME_RE,
  MIN_PASSWORD,
  SESSION_TTL_MS,
  countUsers,
  listUsers,
  getUserById,
  getUserByUsername,
  createUser,
  updateUser,
  deleteUser,
  createSession,
  revokeSession,
  revokeAllSessionsForUser,
  authenticatePassword,
  resolveSession,
  linkOidcIdentity,
  findUserByOidc,
  findUserByEmailLikeUsername,
  hashPassword,
  verifyPassword,
  publicUser,
  setUserAccent,
  validateUsername,
  validatePassword,
};
