'use strict';

// Multi-user auth + project ACL + OIDC (mocked IdP) tests.
// Zero dependencies beyond node:test / node:sqlite.

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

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
  workstreams: [{ id: 'WS1', name: 'Platform', owner: '', purpose: '', status: 'active' }],
  milestones: [{ id: 'M1', name: 'Alpha', target: '2026-08-01', exit: '', status: 'active' }],
  tasks: [
    { id: 'T1', title: 'First', workstream: 'WS1', milestone: 'M1', owner: 'Austen',
      due: '2026-08-01', priority: 'high', status: 'todo', notes: '', tags: [], subtasks: [] },
  ],
  risks: [],
  tags: [],
};

async function startServer(env = {}, { seed = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-auth-'));
  fs.mkdirSync(path.join(dir, 'data', 'projects'), { recursive: true });
  if (seed) {
    fs.writeFileSync(
      path.join(dir, 'data', 'registry.json'),
      JSON.stringify([{ slug: 'seed', name: 'Seed Project', color: '#7511e2',
        createdAt: new Date().toISOString(), archived: false }], null, 2)
    );
    fs.writeFileSync(path.join(dir, 'data', 'projects', 'seed.json'),
      JSON.stringify(SEED_PROJECT, null, 2));
    fs.writeFileSync(path.join(dir, 'data', 'people.json'),
      JSON.stringify({ people: [{ name: 'Austen' }] }, null, 2));
  } else {
    fs.writeFileSync(path.join(dir, 'data', 'registry.json'), '[]\n');
  }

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

  async function req(method, p, body, headers = {}) {
    const h = { ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(base + p, {
      method,
      headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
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
// Unit: password hashing + SQLite helpers
// ---------------------------------------------------------------------------

describe('auth crypto + db helpers', () => {
  const { openDb, closeDb } = require('../lib/db');
  const auth = require('../lib/auth');
  const access = require('../lib/access');
  let tmp;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-db-'));
    await openDb(tmp);
  });
  after(async () => {
    await closeDb();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  });

  test('password hash verifies and rejects wrong password', () => {
    const h = auth.hashPassword('correct-horse');
    assert.equal(auth.verifyPassword('correct-horse', h), true);
    assert.equal(auth.verifyPassword('wrong-horse', h), false);
  });

  test('createUser + session round-trip', async () => {
    const u = await auth.createUser({
      username: 'alice',
      password: 'password123',
      displayName: 'Alice',
      role: 'admin',
    });
    assert.equal(u.username, 'alice');
    assert.equal(u.hasPassword, true);
    const session = await auth.createSession(u.id);
    const resolved = await auth.resolveSession(session.token);
    assert.equal(resolved.id, u.id);
    await auth.revokeSession(session.token);
    assert.equal(await auth.resolveSession(session.token), null);
  });

  test('project membership ranks', async () => {
    const u = await auth.createUser({ username: 'bob', password: 'password123', role: 'member' });
    await access.setMember('alpha', u.id, 'viewer');
    assert.equal(await access.canReadProject(u, 'alpha'), true);
    assert.equal(await access.canEditProject(u, 'alpha'), false);
    await access.setMember('alpha', u.id, 'editor');
    assert.equal(await access.canEditProject(u, 'alpha'), true);
    assert.equal(await access.canManageProject(u, 'alpha'), false);
    await access.setMember('alpha', u.id, 'owner');
    assert.equal(await access.canManageProject(u, 'alpha'), true);
  });

  test('instance admin bypasses membership', async () => {
    const admin = await auth.createUser({ username: 'rooty', password: 'password123', role: 'admin' });
    assert.equal(await access.canManageProject(admin, 'no-membership'), true);
  });
});

// ---------------------------------------------------------------------------
// Unit: OIDC with a mocked IdP
// ---------------------------------------------------------------------------

describe('OIDC helpers with mock IdP', () => {
  const { openDb, closeDb } = require('../lib/db');
  const oidc = require('../lib/oidc');
  let tmp;
  let idp;
  let idpPort;
  let issuedCode;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-oidc-'));
    await openDb(tmp);
    idpPort = await freePort();
    issuedCode = 'good-code';
    idp = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          issuer: `http://127.0.0.1:${idpPort}`,
          authorization_endpoint: `http://127.0.0.1:${idpPort}/auth`,
          token_endpoint: `http://127.0.0.1:${idpPort}/token`,
          userinfo_endpoint: `http://127.0.0.1:${idpPort}/userinfo`,
        }));
        return;
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const params = new URLSearchParams(raw);
          if (params.get('code') !== issuedCode) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
          // nonce is validated when present on the id_token; tests stash it via state row.
          const payload = Buffer.from(JSON.stringify({
            sub: 'oidc-sub-1',
            preferred_username: 'sso.user',
            name: 'SSO User',
            email: 'sso@example.test',
          })).toString('base64url');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: 'access-xyz',
            id_token: header + '.' + payload + '.sig',
            token_type: 'Bearer',
          }));
        });
        return;
      }
      if (url.pathname === '/userinfo') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          sub: 'oidc-sub-1',
          preferred_username: 'sso.user',
          name: 'SSO User',
          email: 'sso@example.test',
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => idp.listen(idpPort, '127.0.0.1', r));
  });

  after(async () => {
    await closeDb();
    await new Promise((r) => idp.close(r));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  });

  test('beginLogin + finishLogin against mock Keycloak-shaped IdP', async () => {
    const cfg = {
      enabled: true,
      provider: 'keycloak',
      clientId: 'tracker',
      clientSecret: 'secret',
      redirectUri: 'http://tracker.test/api/v1/auth/oidc/callback',
      issuer: `http://127.0.0.1:${idpPort}`,
      scopes: 'openid profile email',
      displayName: 'Keycloak',
    };
    const start = await oidc.beginLogin(cfg, { redirectTo: '/p/seed' });
    assert.match(start.authorizationUrl, /\/auth\?/);
    assert.match(start.authorizationUrl, /code_challenge=/);
    assert.match(start.authorizationUrl, /state=/);

    const state = new URL(start.authorizationUrl).searchParams.get('state');
    const identity = await oidc.finishLogin(cfg, { code: issuedCode, state });
    assert.equal(identity.provider, 'keycloak');
    assert.equal(identity.subject, 'oidc-sub-1');
    assert.equal(identity.username, 'sso.user');
    assert.equal(identity.redirectTo, '/p/seed');
  });

  test('configFromEnv detects github and keycloak', () => {
    const gh = oidc.configFromEnv({
      OIDC_PROVIDER: 'github',
      GITHUB_CLIENT_ID: 'abc',
      GITHUB_CLIENT_SECRET: 'def',
      OIDC_REDIRECT_URI: 'http://x/callback',
    });
    assert.equal(gh.enabled, true);
    assert.equal(gh.provider, 'github');
    assert.equal(gh.displayName, 'GitHub');

    const kc = oidc.configFromEnv({
      OIDC_ISSUER: 'https://sso.example/realms/main',
      OIDC_CLIENT_ID: 'tracker',
      OIDC_CLIENT_SECRET: 's',
      OIDC_REDIRECT_URI: 'http://x/callback',
    });
    assert.equal(kc.provider, 'keycloak');
    assert.equal(kc.enabled, true);

    const au = oidc.configFromEnv({
      OIDC_PROVIDER: 'authelia',
      OIDC_ISSUER: 'https://auth.example',
      OIDC_CLIENT_ID: 'tracker',
      OIDC_CLIENT_SECRET: 's',
      OIDC_REDIRECT_URI: 'http://x/callback',
    });
    assert.equal(au.provider, 'authelia');
    assert.equal(au.displayName, 'Authelia');
  });

  test('safeRedirect rejects open redirects', () => {
    assert.equal(oidc.safeRedirect('https://evil.test'), '/');
    assert.equal(oidc.safeRedirect('//evil.test'), '/');
    assert.equal(oidc.safeRedirect('/p/seed'), '/p/seed');
  });
});

// ---------------------------------------------------------------------------
// Integration: multi-user API
// ---------------------------------------------------------------------------

describe('multi-user setup and login', () => {
  let s;
  before(async () => { s = await startServer({ AUTH_REQUIRED: '1' }); });
  after(() => s.stop());

  test('meta advertises setup + authRequired before any user exists', async () => {
    const r = await s.api('GET', '/meta');
    assert.equal(r.status, 200);
    assert.equal(r.body.authRequired, true);
    assert.equal(r.body.setupAvailable, true);
    assert.equal(r.body.multiUser, true);
  });

  test('protected routes reject unauthenticated callers', async () => {
    const r = await s.api('GET', '/projects');
    assert.equal(r.status, 401);
    assert.equal(r.body.error.code, 'unauthorized');
  });

  test('setup creates the first admin and grants owner on existing projects', async () => {
    const r = await s.api('POST', '/auth/setup', {
      username: 'admin',
      password: 'password123',
      displayName: 'Admin',
    });
    assert.equal(r.status, 201);
    assert.ok(r.body.token);
    assert.equal(r.body.user.role, 'admin');

    const me = await s.api('GET', '/auth/me', undefined, {
      Authorization: 'Bearer ' + r.body.token,
    });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.username, 'admin');
    assert.ok(me.body.memberships.some((m) => m.projectSlug === 'seed' && m.role === 'owner'));

    const roster = await s.api('GET', '/people', undefined, {
      Authorization: 'Bearer ' + r.body.token,
    });
    const adminAssignee = roster.body.people.find((person) => person.name === 'Admin');
    assert.equal(adminAssignee.username, 'admin');
    assert.equal(adminAssignee.source, 'user');

    const assigned = await s.api('POST', '/projects/seed/tasks', {
      title: 'Account-backed assignment',
      owner: 'Admin',
    }, { Authorization: 'Bearer ' + r.body.token });
    assert.equal(assigned.status, 201);
    assert.equal(assigned.body.owner, 'Admin');
  });

  test('setup cannot run twice', async () => {
    const r = await s.api('POST', '/auth/setup', {
      username: 'other',
      password: 'password123',
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'setup_complete');
  });

  test('login returns a session; bad password is 401', async () => {
    const bad = await s.api('POST', '/auth/login', {
      username: 'admin',
      password: 'nope-nope',
    });
    assert.equal(bad.status, 401);

    const ok = await s.api('POST', '/auth/login', {
      username: 'admin',
      password: 'password123',
    });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.token);
  });
});

describe('project-level ACL', () => {
  let s;
  let adminToken;
  let aliceToken;
  let aliceId;

  before(async () => {
    s = await startServer();
    const setup = await s.api('POST', '/auth/setup', {
      username: 'admin',
      password: 'password123',
    });
    assert.equal(setup.status, 201);
    adminToken = setup.body.token;

    const alice = await s.api('POST', '/users', {
      username: 'alice',
      password: 'password123',
      role: 'member',
    }, { Authorization: 'Bearer ' + adminToken });
    assert.equal(alice.status, 201);
    aliceId = alice.body.id;

    const login = await s.api('POST', '/auth/login', {
      username: 'alice',
      password: 'password123',
    });
    aliceToken = login.body.token;
  });
  after(() => s.stop());

  const as = (token) => ({ Authorization: 'Bearer ' + token });

  test('member without membership cannot see the seed project', async () => {
    const list = await s.api('GET', '/projects', undefined, as(aliceToken));
    assert.equal(list.status, 200);
    assert.equal(list.body.projects.length, 0);

    const state = await s.api('GET', '/projects/seed/state', undefined, as(aliceToken));
    assert.equal(state.status, 403);
  });

  test('granting editor lets them read and write tasks but not manage members', async () => {
    const add = await s.api('POST', '/projects/seed/members', {
      userId: aliceId,
      role: 'editor',
    }, as(adminToken));
    assert.equal(add.status, 201);

    const state = await s.api('GET', '/projects/seed/state', undefined, as(aliceToken));
    assert.equal(state.status, 200);

    const task = await s.api('POST', '/projects/seed/tasks', {
      title: 'Alice task',
      workstream: 'WS1',
    }, as(aliceToken));
    assert.equal(task.status, 201);

    const members = await s.api('POST', '/projects/seed/members', {
      username: 'admin',
      role: 'viewer',
    }, as(aliceToken));
    assert.equal(members.status, 403);

    const del = await s.api('DELETE', '/projects/seed', undefined, as(aliceToken));
    assert.equal(del.status, 403);
  });

  test('overview only rolls up projects the caller can see', async () => {
    // Create a second project owned only by admin.
    const created = await s.api('POST', '/projects', { name: 'Secret' }, as(adminToken));
    assert.equal(created.status, 201);

    const aliceOverview = await s.api('GET', '/overview', undefined, as(aliceToken));
    assert.equal(aliceOverview.status, 200);
    assert.ok(aliceOverview.body.projects.every((p) => p.slug === 'seed'));
    assert.equal(aliceOverview.body.projects.some((p) => p.slug === 'secret'), false);

    const adminOverview = await s.api('GET', '/overview', undefined, as(adminToken));
    assert.ok(adminOverview.body.projects.some((p) => p.slug === 'secret'));
  });

  test('viewer cannot mutate', async () => {
    await s.api('PATCH', '/projects/seed/members/' + aliceId, { role: 'viewer' }, as(adminToken));
    const r = await s.api('POST', '/projects/seed/tasks', { title: 'nope' }, as(aliceToken));
    assert.equal(r.status, 403);
  });

  test('owner can remove a member', async () => {
    const r = await s.api('DELETE', '/projects/seed/members/' + aliceId, undefined, as(adminToken));
    assert.equal(r.status, 204);
    const state = await s.api('GET', '/projects/seed/state', undefined, as(aliceToken));
    assert.equal(state.status, 403);
  });

  test('creating a project makes the creator the owner', async () => {
    // Re-add alice as nothing; she creates her own project.
    const created = await s.api('POST', '/projects', { name: 'Alice Lab' }, as(aliceToken));
    assert.equal(created.status, 201);
    const members = await s.api('GET', '/projects/' + created.body.slug + '/members',
      undefined, as(aliceToken));
    assert.equal(members.status, 200);
    assert.ok(members.body.members.some((m) => m.userId === aliceId && m.role === 'owner'));
  });

  test('accent is per-user; members can change theirs without admin', async () => {
    const aliceGet = await s.api('GET', '/settings', undefined, as(aliceToken));
    assert.equal(aliceGet.status, 200);
    assert.equal(aliceGet.body.scope, 'user');
    assert.equal(aliceGet.body.resolved.accent, '#2f6feb');

    const aliceSet = await s.api('PATCH', '/settings', { accent: '#be123c' }, as(aliceToken));
    assert.equal(aliceSet.status, 200);
    assert.equal(aliceSet.body.resolved.accent, '#be123c');

    const adminGet = await s.api('GET', '/settings', undefined, as(adminToken));
    assert.equal(adminGet.body.resolved.accent, '#2f6feb');

    const adminSet = await s.api('PATCH', '/settings', { accent: '#0d9488' }, as(adminToken));
    assert.equal(adminSet.body.resolved.accent, '#0d9488');
    assert.equal((await s.api('GET', '/settings', undefined, as(aliceToken))).body.resolved.accent, '#be123c');

    const reset = await s.api('PATCH', '/settings', { accent: '' }, as(aliceToken));
    assert.equal(reset.body.resolved.accent, '#2f6feb');
  });

  test('classification banner still requires instance admin', async () => {
    const denied = await s.api('PATCH', '/settings', {
      classification: { enabled: true, level: 'cui' },
    }, as(aliceToken));
    assert.equal(denied.status, 403);

    const ok = await s.api('PATCH', '/settings', {
      classification: { enabled: true, level: 'cui' },
    }, as(adminToken));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.settings.classification.enabled, true);
  });

  test('legacy API_TOKEN acts as instance admin', async () => {
    s.stop();
    s = await startServer({
      API_TOKEN: 'svc-token',
      BOOTSTRAP_ADMIN_USER: 'boot',
      BOOTSTRAP_ADMIN_PASSWORD: 'password123',
    });
    const r = await s.api('GET', '/projects', undefined, {
      Authorization: 'Bearer svc-token',
    });
    assert.equal(r.status, 200);
    assert.ok(r.body.projects.some((p) => p.slug === 'seed'));
  });
});

describe('bootstrap admin from env', () => {
  let s;
  after(() => s && s.stop());

  test('BOOTSTRAP_ADMIN_* creates an admin on boot', async () => {
    s = await startServer({
      BOOTSTRAP_ADMIN_USER: 'envadmin',
      BOOTSTRAP_ADMIN_PASSWORD: 'password123',
      BOOTSTRAP_ADMIN_NAME: 'Env Admin',
    });
    const meta = await s.api('GET', '/meta');
    assert.equal(meta.body.setupAvailable, false);
    assert.equal(meta.body.multiUser, true);

    const login = await s.api('POST', '/auth/login', {
      username: 'envadmin',
      password: 'password123',
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.displayName, 'Env Admin');
    assert.equal(login.body.user.role, 'admin');
  });
});

describe('OIDC login end-to-end via auth routes', () => {
  let s;
  let idp;
  let idpPort;

  before(async () => {
    idpPort = await freePort();
    idp = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          issuer: `http://127.0.0.1:${idpPort}`,
          authorization_endpoint: `http://127.0.0.1:${idpPort}/auth`,
          token_endpoint: `http://127.0.0.1:${idpPort}/token`,
          userinfo_endpoint: `http://127.0.0.1:${idpPort}/userinfo`,
        }));
      }
      if (url.pathname === '/token') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
          const payload = Buffer.from(JSON.stringify({
            sub: 'kc-99',
            preferred_username: 'kim',
            name: 'Kim Keycloak',
            email: 'kim@example.test',
          })).toString('base64url');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: 't',
            id_token: header + '.' + payload + '.x',
            token_type: 'Bearer',
          }));
        });
        return;
      }
      if (url.pathname === '/userinfo') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          sub: 'kc-99',
          preferred_username: 'kim',
          name: 'Kim Keycloak',
          email: 'kim@example.test',
        }));
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => idp.listen(idpPort, '127.0.0.1', r));

    // Start tracker first so we know its port for redirect_uri, then... we need
    // redirect_uri in env before start. Use a fixed free port for tracker.
  });

  after(async () => {
    if (s) s.stop();
    await new Promise((r) => idp.close(r));
  });

  test('oidc start redirects; callback provisions first user as admin', async () => {
    const trackerPort = await freePort();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-oidc-e2e-'));
    fs.mkdirSync(path.join(dir, 'data', 'projects'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data', 'registry.json'),
      JSON.stringify([{ slug: 'seed', name: 'Seed', color: '#7511e2',
        createdAt: new Date().toISOString(), archived: false }], null, 2));
    fs.writeFileSync(path.join(dir, 'data', 'projects', 'seed.json'),
      JSON.stringify(SEED_PROJECT, null, 2));
    fs.writeFileSync(path.join(dir, 'data', 'people.json'),
      JSON.stringify({ people: [{ name: 'Austen' }] }, null, 2));

    const child = spawn(process.execPath, [SERVER], {
      env: {
        ...process.env,
        PORT: String(trackerPort),
        HOST: '127.0.0.1',
        DATA_DIR: path.join(dir, 'data'),
        EXPORTS_DIR: path.join(dir, 'exports'),
        LOG_REQUESTS: '0',
        AUTH_REQUIRED: '1',
        OIDC_PROVIDER: 'keycloak',
        OIDC_ISSUER: `http://127.0.0.1:${idpPort}`,
        OIDC_CLIENT_ID: 'tracker',
        OIDC_CLIENT_SECRET: 'secret',
        OIDC_REDIRECT_URI: `http://127.0.0.1:${trackerPort}/auth/callback`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const base = `http://127.0.0.1:${trackerPort}`;
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error('exit ' + child.exitCode + stderr);
      try { if ((await fetch(base + '/healthz')).ok) break; } catch (_) {}
      await new Promise((r) => setTimeout(r, 50));
    }
    s = {
      stop() {
        child.kill('SIGKILL');
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
      },
    };

    const providers = await fetch(base + '/api/v1/auth/providers').then((r) => r.json());
    assert.ok(providers.providers.some((p) => p.id === 'keycloak'));

    const startRes = await fetch(base + '/api/v1/auth/oidc/start?redirect=/p/seed', {
      redirect: 'manual',
    });
    assert.equal(startRes.status, 302);
    const loc = startRes.headers.get('location');
    assert.match(loc, new RegExp('127\\.0\\.0\\.1:' + idpPort));
    const authorizationUrl = new URL(loc);
    assert.equal(authorizationUrl.searchParams.get('redirect_uri'), base + '/auth/callback');
    const state = authorizationUrl.searchParams.get('state');

    const cb = await fetch(
      base + '/auth/callback?code=abc&state=' + encodeURIComponent(state),
      { redirect: 'manual' }
    );
    assert.equal(cb.status, 302);
    const landed = new URL(cb.headers.get('location'), base);
    assert.equal(landed.pathname, '/login');
    const token = landed.searchParams.get('token');
    assert.ok(token);

    const me = await fetch(base + '/api/v1/auth/me', {
      headers: { Authorization: 'Bearer ' + token },
    }).then((r) => r.json());
    assert.equal(me.user.username, 'kim');
    assert.equal(me.user.role, 'admin');
    assert.ok(me.memberships.some((m) => m.projectSlug === 'seed'));
  });
});

// Silence unused import in case of older node
void crypto;
