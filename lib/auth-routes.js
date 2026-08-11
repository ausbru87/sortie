'use strict';

// HTTP handlers for /api/v1/auth/* and /api/v1/users, plus request auth
// resolution used by the main server.

const auth = require('./auth');
const access = require('./access');
const oidc = require('./oidc');

function createAuthLayer({ ApiError, readBody, sendJson, getProjectSlugs }) {
  const unauthorized = (msg) => {
    const err = new ApiError(401, 'unauthorized', msg || 'authentication required');
    err.headers = { 'WWW-Authenticate': 'Bearer realm="project-tracker"' };
    return err;
  };
  const forbidden = (msg) => new ApiError(403, 'forbidden', msg || 'forbidden');

  let oidcCfg = oidc.configFromEnv(process.env);

  function reloadOidcConfig(env = process.env) {
    oidcCfg = oidc.configFromEnv(env);
    return oidcCfg;
  }

  async function multiUserEnabled() {
    return (await auth.countUsers()) > 0 || process.env.AUTH_REQUIRED === '1';
  }

  async function authRequired(apiToken) {
    return Boolean(apiToken) || await multiUserEnabled();
  }

  function bearerToken(req) {
    const header = req.headers['authorization'] || '';
    const m = /^Bearer\s+(.+)$/i.exec(header);
    return m ? m[1] : null;
  }

  /**
   * Resolve the caller. Attaches `req.user` when authenticated.
   * - Legacy API_TOKEN still works as a synthetic instance admin.
   * - Session tokens resolve to real users.
   * When auth is not required and no credential is given, req.user stays null
   * (open mode — membership checks are skipped by the caller).
   */
  async function resolveAuth(req, { apiToken } = {}) {
    const token = bearerToken(req);
    if (apiToken) {
      if (!token) {
        if (await multiUserEnabled()) throw unauthorized('missing Authorization: Bearer <token>');
        // Legacy open-or-token mode: API_TOKEN set means auth required.
        throw unauthorized('missing Authorization: Bearer <token>');
      }
      const given = Buffer.from(token);
      const want = Buffer.from(apiToken);
      if (given.length === want.length && require('crypto').timingSafeEqual(given, want)) {
        req.user = {
          id: 'service',
          username: 'api-token',
          displayName: 'API token',
          role: 'admin',
          isServiceToken: true,
        };
        return req.user;
      }
      // Fall through: might be a user session while API_TOKEN is also configured.
    }

    if (token) {
      const user = await auth.resolveSession(token);
      if (user) {
        req.user = user;
        return user;
      }
      // In open mode an unknown bearer is ignored so legacy clients that send
      // a stale header do not suddenly start failing.
      if (!(await authRequired(apiToken))) {
        req.user = null;
        return null;
      }
      throw forbidden(apiToken ? 'invalid API token' : 'invalid session');
    }

    if (await authRequired(apiToken)) {
      throw unauthorized('missing Authorization: Bearer <token>');
    }
    req.user = null;
    return null;
  }

  function requireUser(req) {
    if (!req.user) throw unauthorized('authentication required');
    return req.user;
  }

  function requireAdmin(req) {
    const user = requireUser(req);
    if (!access.isInstanceAdmin(user)) throw forbidden('instance admin role required');
    return user;
  }

  /** Skip membership enforcement in classic open / shared-token-only mode. */
  async function enforceMembership() {
    return multiUserEnabled();
  }

  async function requireProjectAccess(req, slug, minRole) {
    if (!(await enforceMembership())) return;
    const user = requireUser(req);
    if (!(await access.hasProjectRole(user, slug, minRole))) {
      throw forbidden('project ' + minRole + ' role required');
    }
  }

  function publicAuthPaths() {
    return new Set([
      '/meta',
      '/auth/providers',
      '/auth/setup',
      '/auth/login',
      '/auth/oidc/start',
      '/auth/oidc/callback',
    ]);
  }

  function isPublicAuthPath(relPath) {
    // relPath like "/auth/login" or "/meta"
    if (publicAuthPaths().has(relPath)) return true;
    // allow exact match only for setup/login; oidc start may have query
    if (relPath.startsWith('/auth/oidc/start')) return true;
    if (relPath.startsWith('/auth/oidc/callback')) return true;
    return false;
  }

  // ----- handlers -----

  async function getProviders(req, res) {
    const providers = [];
    if (true) {
      providers.push({ id: 'password', name: 'Username and password' });
    }
    const sso = oidc.providerSummary(oidcCfg);
    if (sso) providers.push(sso);
    sendJson(res, 200, {
      authRequired: await authRequired(process.env.API_TOKEN || ''),
      setupAvailable: (await auth.countUsers()) === 0,
      providers,
      multiUser: await multiUserEnabled(),
    });
  }

  async function setup(req, res) {
    if ((await auth.countUsers()) > 0) {
      throw new ApiError(409, 'setup_complete', 'an admin user already exists; use /auth/login');
    }
    const body = await readBody(req);
    const username = body.username;
    const password = body.password;
    const displayName = body.displayName;
    try {
      const user = await auth.createUser({
        username,
        password,
        displayName,
        role: 'admin',
      });
      const slugs = typeof getProjectSlugs === 'function' ? await getProjectSlugs() : [];
      await access.grantOwnerOnAllProjects(user.id, slugs);
      const session = await auth.createSession(user.id);
      sendJson(res, 201, { token: session.token, expiresAt: session.expiresAt, user });
    } catch (e) {
      if (e.code === 'invalid_username' || e.code === 'invalid_password') {
        throw new ApiError(422, 'validation_failed', 'request body failed validation', [
          { field: e.code === 'invalid_username' ? 'username' : 'password', message: e.message },
        ]);
      }
      if (e.code === 'username_taken') {
        throw new ApiError(409, 'username_taken', e.message);
      }
      throw e;
    }
  }

  async function login(req, res) {
    const body = await readBody(req);
    const username = body.username;
    const password = body.password;
    if (username == null || password == null) {
      throw new ApiError(422, 'validation_failed', 'request body failed validation', [
        { field: username == null ? 'username' : 'password', message: 'is required' },
      ]);
    }
    const user = await auth.authenticatePassword(String(username), String(password));
    if (!user) throw unauthorized('invalid username or password');
    const session = await auth.createSession(user.id);
    sendJson(res, 200, { token: session.token, expiresAt: session.expiresAt, user });
  }

  async function logout(req, res) {
    const token = bearerToken(req);
    if (token) await auth.revokeSession(token);
    res.writeHead(204);
    res.end();
  }

  async function me(req, res) {
    const user = requireUser(req);
    if (user.isServiceToken) {
      return sendJson(res, 200, { user, memberships: [] });
    }
    const memberships = await access.listMembershipsForUser(user.id);
    sendJson(res, 200, { user, memberships });
  }

  async function oidcStart(req, res) {
    const q = new URL(req.url, 'http://localhost').searchParams;
    const redirectTo = q.get('redirect') || '/';
    try {
      const { authorizationUrl } = await oidc.beginLogin(oidcCfg, { redirectTo });
      res.writeHead(302, { Location: authorizationUrl });
      res.end();
    } catch (e) {
      if (e.code === 'oidc_disabled' || e.code === 'oidc_misconfigured') {
        throw new ApiError(503, e.code, e.message);
      }
      if (e.code === 'oidc_discovery_failed') {
        throw new ApiError(502, e.code, e.message);
      }
      throw e;
    }
  }

  function sanitizeUsername(raw, fallback) {
    let u = String(raw || fallback || 'user').toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
    u = u.replace(/^-+|-+$/g, '');
    if (!u || !/^[a-z0-9]/.test(u)) u = 'user-' + u;
    if (u.length < 2) u = (u + 'xx').slice(0, 2);
    if (u.length > 63) u = u.slice(0, 63);
    return u;
  }

  async function provisionOidcUser(identity) {
    let user = await auth.findUserByOidc(identity.provider, identity.subject);
    if (user) return user;

    // Link to an existing local account with the same username when possible.
    const preferred = sanitizeUsername(
      identity.username || (identity.email && identity.email.split('@')[0]),
      'user'
    );
    let existing = await auth.getUserByUsername(preferred);
    if (!existing && identity.email) {
      existing = await auth.findUserByEmailLikeUsername(identity.email);
    }
    if (existing) {
      await auth.linkOidcIdentity(existing.id, identity);
      return existing;
    }

    const isFirst = (await auth.countUsers()) === 0;
    let username = preferred;
    let i = 2;
    while (await auth.getUserByUsername(username)) {
      username = (preferred.slice(0, 60) + '-' + i).slice(0, 63);
      i += 1;
    }
    user = await auth.createUser({
      username,
      password: null,
      displayName: identity.displayName,
      role: isFirst ? 'admin' : 'member',
      allowNoPassword: true,
    });
    await auth.linkOidcIdentity(user.id, identity);
    if (isFirst) {
      const slugs = typeof getProjectSlugs === 'function' ? await getProjectSlugs() : [];
      await access.grantOwnerOnAllProjects(user.id, slugs);
    }
    return user;
  }

  async function oidcCallback(req, res) {
    const q = new URL(req.url, 'http://localhost').searchParams;
    if (q.get('error')) {
      throw new ApiError(401, 'oidc_denied', q.get('error_description') || q.get('error'));
    }
    const code = q.get('code');
    const state = q.get('state');
    if (!code || !state) {
      throw new ApiError(400, 'oidc_invalid_callback', 'code and state are required');
    }
    let identity;
    try {
      identity = await oidc.finishLogin(oidcCfg, { code, state });
    } catch (e) {
      const map = {
        oidc_disabled: 503,
        oidc_invalid_state: 401,
        oidc_token_failed: 401,
        oidc_userinfo_failed: 401,
        oidc_nonce_mismatch: 401,
        oidc_discovery_failed: 502,
      };
      if (e.code && map[e.code]) throw new ApiError(map[e.code], e.code, e.message);
      throw e;
    }
    const user = await provisionOidcUser(identity);
    const session = await auth.createSession(user.id);
    // Hand the session to the browser via a redirect fragment-free query that
    // the login page consumes once, then stores in localStorage.
    const dest = new URL(identity.redirectTo || '/login', 'http://localhost');
    // Always land on /login so the UI can persist the token, then bounce home.
    const loc = '/login?token=' + encodeURIComponent(session.token) +
      '&redirect=' + encodeURIComponent(dest.pathname + dest.search);
    res.writeHead(302, { Location: loc });
    res.end();
  }

  async function listUsers(req, res) {
    requireAdmin(req);
    sendJson(res, 200, { users: await auth.listUsers() });
  }

  async function createUserHandler(req, res) {
    requireAdmin(req);
    const body = await readBody(req);
    try {
      const user = await auth.createUser({
        username: body.username,
        password: body.password,
        displayName: body.displayName,
        role: body.role || 'member',
      });
      sendJson(res, 201, user, { Location: '/api/v1/users/' + user.id });
    } catch (e) {
      if (e.code === 'invalid_username' || e.code === 'invalid_password' || e.code === 'invalid_role') {
        throw new ApiError(422, 'validation_failed', 'request body failed validation', [
          { field: e.code.replace('invalid_', ''), message: e.message },
        ]);
      }
      if (e.code === 'username_taken') throw new ApiError(409, 'username_taken', e.message);
      throw e;
    }
  }

  async function updateUserHandler(req, res, { id }) {
    requireAdmin(req);
    const body = await readBody(req);
    try {
      const user = await auth.updateUser(id, body);
      if (!user) throw new ApiError(404, 'not_found', 'no such user');
      sendJson(res, 200, user);
    } catch (e) {
      if (e.code === 'invalid_username' || e.code === 'invalid_password' || e.code === 'invalid_role') {
        throw new ApiError(422, 'validation_failed', 'request body failed validation', [
          { field: e.code.replace('invalid_', ''), message: e.message },
        ]);
      }
      if (e.code === 'username_taken') throw new ApiError(409, 'username_taken', e.message);
      throw e;
    }
  }

  async function deleteUserHandler(req, res, { id }) {
    const actor = requireAdmin(req);
    if (actor.id === id) throw forbidden('cannot delete your own account');
    if (!(await auth.deleteUser(id))) throw new ApiError(404, 'not_found', 'no such user');
    res.writeHead(204);
    res.end();
  }

  async function listMembers(req, res, { slug }) {
    await requireProjectAccess(req, slug, 'viewer');
    if (!(await enforceMembership()) && !req.user) {
      return sendJson(res, 200, { members: [] });
    }
    requireUser(req);
    sendJson(res, 200, { members: await access.listMembers(slug) });
  }

  async function addMember(req, res, { slug }) {
    await requireProjectAccess(req, slug, 'owner');
    const body = await readBody(req);
    let userId = body.userId;
    if (!userId && body.username) {
      const row = await auth.getUserByUsername(String(body.username));
      if (!row) throw new ApiError(404, 'not_found', 'no such user');
      userId = row.id;
    }
    if (!userId) {
      throw new ApiError(422, 'validation_failed', 'request body failed validation', [
        { field: 'userId', message: 'userId or username is required' },
      ]);
    }
    if (!(await auth.getUserById(userId))) throw new ApiError(404, 'not_found', 'no such user');
    const role = body.role || 'editor';
    try {
      const member = await access.setMember(slug, userId, role);
      const u = await auth.getUserById(userId);
      sendJson(res, 201, {
        projectSlug: slug,
        userId,
        username: u.username,
        displayName: u.displayName,
        role: member.role,
        createdAt: member.createdAt,
      });
    } catch (e) {
      if (e.code === 'invalid_role') {
        throw new ApiError(422, 'validation_failed', 'request body failed validation', [
          { field: 'role', message: e.message },
        ]);
      }
      throw e;
    }
  }

  async function updateMember(req, res, { slug, userId }) {
    await requireProjectAccess(req, slug, 'owner');
    const body = await readBody(req);
    if (!(await access.getMembership(slug, userId))) {
      throw new ApiError(404, 'not_found', 'user is not a member of this project');
    }
    try {
      const member = await access.setMember(slug, userId, body.role);
      sendJson(res, 200, member);
    } catch (e) {
      if (e.code === 'invalid_role') {
        throw new ApiError(422, 'validation_failed', 'request body failed validation', [
          { field: 'role', message: e.message },
        ]);
      }
      throw e;
    }
  }

  async function removeMemberHandler(req, res, { slug, userId }) {
    await requireProjectAccess(req, slug, 'owner');
    if (!(await access.removeMember(slug, userId))) {
      throw new ApiError(404, 'not_found', 'user is not a member of this project');
    }
    res.writeHead(204);
    res.end();
  }

  async function bootstrapFromEnv(env = process.env) {
    const user = env.BOOTSTRAP_ADMIN_USER;
    const pass = env.BOOTSTRAP_ADMIN_PASSWORD;
    if (!user || !pass) return null;
    if ((await auth.countUsers()) > 0) return null;
    const created = await auth.createUser({
      username: user,
      password: pass,
      displayName: env.BOOTSTRAP_ADMIN_NAME || user,
      role: 'admin',
    });
    const slugs = typeof getProjectSlugs === 'function' ? await getProjectSlugs() : [];
    await access.grantOwnerOnAllProjects(created.id, slugs);
    console.log('[auth] bootstrap admin created: ' + created.username);
    return created;
  }

  return {
    reloadOidcConfig,
    multiUserEnabled,
    authRequired,
    resolveAuth,
    requireUser,
    requireAdmin,
    enforceMembership,
    requireProjectAccess,
    isPublicAuthPath,
    bootstrapFromEnv,
    handlers: {
      getProviders,
      setup,
      login,
      logout,
      me,
      oidcStart,
      oidcCallback,
      listUsers,
      createUserHandler,
      updateUserHandler,
      deleteUserHandler,
      listMembers,
      addMember,
      updateMember,
      removeMemberHandler,
    },
  };
}

module.exports = { createAuthLayer };
