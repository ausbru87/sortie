'use strict';

// OIDC / OAuth login for GitHub, Authelia, Keycloak, or any generic OIDC IdP.
//
// Configuration (env):
//   OIDC_PROVIDER   github | authelia | keycloak | oidc   (optional hint)
//   OIDC_ISSUER     issuer URL (required for authelia/keycloak/oidc)
//   OIDC_CLIENT_ID
//   OIDC_CLIENT_SECRET
//   OIDC_REDIRECT_URI   e.g. https://tracker.example/api/v1/auth/oidc/callback
//   OIDC_SCOPES         default openid profile email
//   GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET  (alias when provider=github)
//
// `fetchImpl` is injectable so the test suite can drive the code path without
// a real IdP.

const crypto = require('crypto');
const { getDb } = require('./db');

const STATE_TTL_MS = 10 * 60 * 1000;

function configFromEnv(env = process.env) {
  const provider = (env.OIDC_PROVIDER || '').toLowerCase() || detectProvider(env);
  const clientId = env.OIDC_CLIENT_ID || env.GITHUB_CLIENT_ID || '';
  const clientSecret = env.OIDC_CLIENT_SECRET || env.GITHUB_CLIENT_SECRET || '';
  const redirectUri = env.OIDC_REDIRECT_URI || '';
  const issuer = (env.OIDC_ISSUER || '').replace(/\/$/, '');
  const scopes = env.OIDC_SCOPES || defaultScopes(provider);
  const enabled = Boolean(clientId && clientSecret && redirectUri && (provider === 'github' || issuer));
  return {
    enabled,
    provider: provider || (enabled ? 'oidc' : ''),
    clientId,
    clientSecret,
    redirectUri,
    issuer,
    scopes,
    displayName: displayNameFor(provider, env.OIDC_DISPLAY_NAME),
  };
}

function detectProvider(env) {
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) return 'github';
  if (env.OIDC_ISSUER) {
    const iss = env.OIDC_ISSUER.toLowerCase();
    if (iss.includes('github.com')) return 'github';
    if (iss.includes('authelia')) return 'authelia';
    if (iss.includes('keycloak') || /\/realms\//.test(iss)) return 'keycloak';
    return 'oidc';
  }
  return '';
}

function defaultScopes(provider) {
  if (provider === 'github') return 'read:user user:email';
  return 'openid profile email';
}

function displayNameFor(provider, override) {
  if (override) return override;
  if (provider === 'github') return 'GitHub';
  if (provider === 'authelia') return 'Authelia';
  if (provider === 'keycloak') return 'Keycloak';
  if (provider) return 'SSO';
  return '';
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function randomVerifier() {
  return b64url(crypto.randomBytes(32));
}

function challengeS256(verifier) {
  return b64url(crypto.createHash('sha256').update(verifier).digest());
}

async function saveState({ state, verifier, nonce, redirectTo }) {
  const ts = new Date().toISOString();
  const expires = new Date(Date.now() + STATE_TTL_MS).toISOString();
  await getDb().run(`
    INSERT INTO oidc_states (state, verifier, nonce, redirect_to, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `, [state, verifier, nonce, redirectTo || '/', ts, expires]);
}

async function takeState(state) {
  const row = await getDb().get(
    'SELECT * FROM oidc_states WHERE state = ? AND expires_at >= ?', [state, new Date().toISOString()]
  );
  if (!row) return null;
  await getDb().run('DELETE FROM oidc_states WHERE state = ?', [state]);
  return {
    state: row.state,
    verifier: row.verifier,
    nonce: row.nonce,
    redirectTo: row.redirect_to,
  };
}

async function discover(issuer, fetchImpl = fetch) {
  const url = issuer.replace(/\/$/, '') + '/.well-known/openid-configuration';
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    const err = new Error('OIDC discovery failed (' + res.status + ') for ' + url);
    err.code = 'oidc_discovery_failed';
    throw err;
  }
  return res.json();
}

async function endpointsFor(cfg, fetchImpl = fetch) {
  if (cfg.provider === 'github') {
    return {
      authorization_endpoint: 'https://github.com/login/oauth/authorize',
      token_endpoint: 'https://github.com/login/oauth/access_token',
      userinfo_endpoint: 'https://api.github.com/user',
      // GitHub is OAuth2, not OIDC — no id_token / JWKS path.
      github: true,
    };
  }
  if (!cfg.issuer) {
    const err = new Error('OIDC_ISSUER is required for provider ' + cfg.provider);
    err.code = 'oidc_misconfigured';
    throw err;
  }
  return discover(cfg.issuer, fetchImpl);
}

async function beginLogin(cfg, { redirectTo } = {}, fetchImpl = fetch) {
  if (!cfg.enabled) {
    const err = new Error('OIDC is not configured');
    err.code = 'oidc_disabled';
    throw err;
  }
  const meta = await endpointsFor(cfg, fetchImpl);
  const state = b64url(crypto.randomBytes(24));
  const verifier = randomVerifier();
  const nonce = b64url(crypto.randomBytes(24));
  await saveState({ state, verifier, nonce, redirectTo: redirectTo || '/' });

  const url = new URL(meta.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', cfg.redirectUri);
  url.searchParams.set('scope', cfg.scopes);
  url.searchParams.set('state', state);
  if (!meta.github) {
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', challengeS256(verifier));
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return { authorizationUrl: url.toString(), state };
}

async function finishLogin(cfg, { code, state }, fetchImpl = fetch) {
  if (!cfg.enabled) {
    const err = new Error('OIDC is not configured');
    err.code = 'oidc_disabled';
    throw err;
  }
  const st = await takeState(state);
  if (!st) {
    const err = new Error('invalid or expired OIDC state');
    err.code = 'oidc_invalid_state';
    throw err;
  }
  const meta = await endpointsFor(cfg, fetchImpl);

  const body = new URLSearchParams();
  body.set('grant_type', 'authorization_code');
  body.set('code', code);
  body.set('redirect_uri', cfg.redirectUri);
  body.set('client_id', cfg.clientId);
  body.set('client_secret', cfg.clientSecret);
  if (!meta.github) body.set('code_verifier', st.verifier);

  const tokenRes = await fetchImpl(meta.token_endpoint, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  });
  const tokenJson = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenJson.access_token) {
    const err = new Error(
      (tokenJson.error_description || tokenJson.error || 'token exchange failed')
    );
    err.code = 'oidc_token_failed';
    throw err;
  }

  let profile;
  if (meta.github) {
    profile = await githubProfile(tokenJson.access_token, fetchImpl);
  } else {
    profile = await oidcProfile(meta, tokenJson, st.nonce, fetchImpl);
  }

  return {
    provider: cfg.provider || 'oidc',
    subject: String(profile.sub),
    email: profile.email || null,
    username: profile.preferred_username || profile.login || null,
    displayName: profile.name || profile.preferred_username || profile.login || profile.email || 'user',
    profile,
    redirectTo: safeRedirect(st.redirectTo),
  };
}

function safeRedirect(to) {
  if (!to || typeof to !== 'string') return '/';
  if (!to.startsWith('/') || to.startsWith('//')) return '/';
  return to;
}

async function githubProfile(accessToken, fetchImpl) {
  const userRes = await fetchImpl('https://api.github.com/user', {
    headers: {
      Accept: 'application/json',
      Authorization: 'Bearer ' + accessToken,
      'User-Agent': 'project-tracker',
    },
  });
  const user = await userRes.json();
  if (!userRes.ok || user.id == null) {
    const err = new Error('GitHub userinfo failed');
    err.code = 'oidc_userinfo_failed';
    throw err;
  }
  let email = user.email || null;
  if (!email) {
    const er = await fetchImpl('https://api.github.com/user/emails', {
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer ' + accessToken,
        'User-Agent': 'project-tracker',
      },
    });
    if (er.ok) {
      const emails = await er.json();
      const primary = Array.isArray(emails)
        ? (emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified) || emails[0])
        : null;
      if (primary) email = primary.email;
    }
  }
  return {
    sub: String(user.id),
    login: user.login,
    preferred_username: user.login,
    name: user.name || user.login,
    email,
    picture: user.avatar_url,
  };
}

function decodeJwtPayload(jwt) {
  const parts = String(jwt || '').split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch (_) {
    return null;
  }
}

async function oidcProfile(meta, tokenJson, expectedNonce, fetchImpl) {
  let claims = tokenJson.id_token ? decodeJwtPayload(tokenJson.id_token) : null;
  if (claims && expectedNonce && claims.nonce && claims.nonce !== expectedNonce) {
    const err = new Error('OIDC nonce mismatch');
    err.code = 'oidc_nonce_mismatch';
    throw err;
  }
  if (meta.userinfo_endpoint && tokenJson.access_token) {
    const ur = await fetchImpl(meta.userinfo_endpoint, {
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer ' + tokenJson.access_token,
      },
    });
    if (ur.ok) {
      const info = await ur.json();
      claims = Object.assign({}, claims || {}, info);
    }
  }
  if (!claims || claims.sub == null) {
    const err = new Error('OIDC userinfo missing subject');
    err.code = 'oidc_userinfo_failed';
    throw err;
  }
  return claims;
}

function providerSummary(cfg) {
  if (!cfg.enabled) return null;
  return {
    id: cfg.provider || 'oidc',
    name: cfg.displayName,
    startPath: '/api/v1/auth/oidc/start',
  };
}

module.exports = {
  configFromEnv,
  beginLogin,
  finishLogin,
  providerSummary,
  safeRedirect,
  discover,
  // test helpers
  saveState,
  takeState,
  challengeS256,
};
