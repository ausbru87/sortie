# Runbook 2 — controlled-data hardening

Findings from a full egress and data-handling audit of the application, ordered
by priority. Every line reference was read from the code; line numbers may drift
as you edit.

Run this before runbook 3. Several items change the Kubernetes manifests, and
item 4 is made materially worse by enabling ALB access logging.

Priority key: **P1** must be closed before controlled data enters the system ·
**P2** should be closed before go-live · **P3** worth fixing, not blocking.

---

## 1. Browser egress to Google Fonts — P1

**Three lines, one CDN.** `public/index.html:24-26`:

```html
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=JetBrains+Mono:wght@300;400;500;600&display=swap" rel="stylesheet" />
```

Every page load makes two preconnects plus a render-blocking stylesheet GET,
which then triggers further WOFF2 fetches from `fonts.gstatic.com`.

This is the **only** off-origin reference in the entire client. Verified: no
`@font-face` and no `@import` anywhere in the repo; `public/app.js` has exactly
one network call and it is relative (`fetch('/api/v1/' + path)`); no analytics,
no telemetry, no third-party JS, no source maps, no off-origin `<img>` or
`<script>`. All icons and logos are same-origin or inlined SVG.

**No fonts are vendored.** A search for `*.woff *.woff2 *.ttf *.otf *.eot`
across the repo returns zero files.

### Fix

Download Geist and JetBrains Mono WOFF2 files, place them under
`public/brand/fonts/`, and add `@font-face` rules to `public/styles.css` with
`font-display: swap`. Then delete `public/index.html:24-26`.

Two things to get right while you are in there:

- **Add the fonts directory to the Dockerfile.** `public/` is already copied
  wholesale (`COPY public ./public`), so this needs no change — but confirm.
- **Add the new files to the service worker shell list**, `public/sw.js:24-32`,
  so the PWA works offline with correct typography. Fonts have never been
  cached because the SW explicitly declines to intercept cross-origin requests
  (`sw.js:62-64` returns early when `url.origin !== self.location.origin`).

**A mismatch to fix at the same time:** the `<link>` requests *Geist* and
*JetBrains Mono*, but the CSS asks for `"Geist Mono"` as its second choice in
all 36 monospace declarations. `Geist Mono` is never downloaded — it is a dead
entry in every fallback chain. Decide which mono family you actually want and
make the two agree.

### Behaviour if you skip this

The fallback chain is graceful — prose degrades to `-apple-system` /
`Segoe UI` / `Roboto` / `sans-serif`, mono to generic `monospace`, and
`display=swap` means text paints immediately rather than blocking invisibly.

But in an egress-blocked network the requests are still *attempted* on every
load, and `<link rel="stylesheet">` is render-blocking. If your egress control
drops packets silently rather than rejecting them, the page stalls until browser
timeout. A proxy returning `403` or a TCP reset fails fast; a DNS blackhole does
not. Do not rely on the fallback — vendor the fonts.

Note also that `public/styles.css:108`, the classification banner itself, uses
the CDN-dependent mono stack. The marking renders in a fallback font today.

---

## 2. Server egress to github.com — P1

`lib/oidc.js` hardcodes five GitHub endpoints across three sites:

```js
// lib/oidc.js:114-123 — endpointsFor(), short-circuits before OIDC discovery
if (cfg.provider === 'github') {
  return {
    authorization_endpoint: 'https://github.com/login/oauth/authorize',
    token_endpoint: 'https://github.com/login/oauth/access_token',
    userinfo_endpoint: 'https://api.github.com/user',
    github: true,
  };
}
```

Plus `https://api.github.com/user` at `lib/oidc.js:222` and
`https://api.github.com/user/emails` at `:237`.

**Selection is implicit and easy to trigger by accident.** `detectProvider()` at
`lib/oidc.js:42-52` routes all authentication to github.com if either
`GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are set, **or** the configured
`OIDC_ISSUER` string merely contains `github.com`. There is no flag that
disables this branch.

### Fix

Delete the `provider === 'github'` path entirely: `lib/oidc.js:114-123` and the
`githubProfile()` function at `:221-260`. Remove `github` from
`detectProvider()`. GitHub is OAuth2 rather than OIDC and is the only provider
that bypasses `discover()`; every other provider derives its endpoints from the
configured issuer's discovery document, so nothing else depends on this code.

Update the tests: `test/auth.test.js:272-301` asserts
`configFromEnv` detects `github`.

### Legitimate server egress, to allowlist rather than remove

- `${OIDC_ISSUER}/.well-known/openid-configuration` — `lib/oidc.js:103-112`
- the `token_endpoint` from that discovery document — `lib/oidc.js:180` (a POST
  carrying `client_secret` in the body, not the URL)
- the `userinfo_endpoint` — `lib/oidc.js:280`

All three are entirely issuer-derived. The GovCloud IdP is **Keycloak**, so the
issuer will be an in-boundary host you control — which makes the NetworkPolicy in
runbook 3 step 9 a tight egress allowlist rather than a hole. Confirm the
Keycloak instance is inside the boundary and reachable from the pod subnet
before deploying; if it is not, OIDC login fails closed at
`/.well-known/openid-configuration` with a 502 and nobody can sign in.

Outside the auth path, `server.js` and every other `lib/` module make **no**
outbound calls at all. The only `http` usage in `server.js` is
`http.createServer`.

---

## 3. No security headers at all — P1

None of `Content-Security-Policy`, `Strict-Transport-Security`,
`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, or
`Permissions-Policy` is set anywhere — not in the application, not in
the Helm Ingress (`helm/sortie`, when enabled).

The complete response header set is `Content-Type`, `Content-Length`, and
`Cache-Control: no-cache` (static only; JSON responses carry no
`Cache-Control`).

### The good news: there is a real single chokepoint

`server.js:2597-2598`, inside `requestHandler`, iterates a header map and calls
`res.setHeader(k, v)` **before any route runs**. Values set via `setHeader`
survive later `writeHead(code, {...})` calls because Node merges them. Adding
security headers there covers every response — static HTML, JSON, `/healthz`,
`/openapi.yaml`, and the OIDC 302s.

Do **not** patch the individual emitters instead. There are four
(`sendJson` at `server.js:1232`, `sendText` at `:1240`, `serveStatic`'s inline
`writeHead` at `:1384`, and `/openapi.yaml`'s separate `writeHead` at `:2613`),
plus bare `res.writeHead(204)` calls at six sites and the OIDC redirects at
`lib/auth-routes.js:220` and `:315` that bypass all four.

### CSP has a blocker you must handle

`public/index.html` contains **two inline `<script>` blocks**: lines 29-67 and
68-77. A `script-src 'self'` policy without a nonce or hash kills both, which
would break the pre-paint theme bootstrap **and** the pre-paint classification
banner replay (see item 5).

Options, in order of preference:

1. Move both blocks to a same-origin file. Cleanest, but the first block exists
   specifically to run before first paint, so measure for a flash of unstyled
   content.
2. Compute SHA-256 hashes of the block contents and use `script-src
   'sha256-...'`. Static, no server changes, but the hash must be updated
   whenever the inline code changes — easy to forget.
3. Generate a per-request nonce in `requestHandler` and inject it. Requires
   templating `index.html`, which the server currently does not do at all —
   `serveStatic` streams the file byte-for-byte.

Also scope `style-src` carefully: inline `style` properties are set at
`public/index.html:57-58` and `public/app.js:1149`, `1162-1163`, `2046`,
`2065-2066`. And note `public/app.js:38` supports an `html:` attribute that
writes `innerHTML`, which matters if you consider `require-trusted-types-for`.

---

## 4. A live session token travels in a redirect URL — P1

`lib/auth-routes.js:313-314`, at the end of the OIDC callback:

```js
const loc = '/login?token=' + encodeURIComponent(session.token) +
  '&redirect=' + encodeURIComponent(dest.pathname + dest.search);
```

The session token is a 256-bit bearer credential with a 14-day TTL, and it is
placed in a `Location` header. That puts it in **browser history**, in **any
reverse-proxy or load-balancer access log**, and in any `Referer` that page
emits.

`public/app.js:1318-1321` calls `history.replaceState({}, '', '/login')` to
scrub the address bar, but that happens after the fact and does nothing about
server-side logs.

**This is why runbook 2 comes before runbook 3.** Runbook 3 enables ALB access
logging to S3, which is a normal control requirement — and which would begin
durably recording live session tokens.

The application's own request log is fine: `server.js:2590-2594` logs
`pathname` only, with the query string already stripped at `:2582`.

### Fix options

- **Preferred:** set an `HttpOnly; Secure; SameSite=Lax` cookie in the callback
  response instead of passing the token through the URL. This is a larger change
  because `public/app.js:25-33` reads the token from `localStorage` and sends it
  as `Authorization: Bearer`, so both sides move together.
- **Smaller:** issue a single-use, short-TTL (30-second) exchange code in the
  redirect, which the login page immediately trades for the real token via a
  `POST`. Reuses the existing `oidc_states` table pattern. A leaked log line
  then contains a value that is already consumed and expired.

### Related: tokens live in `localStorage`

`public/app.js:25-33`. Readable by any script on the origin, with no `HttpOnly`,
`Secure`, or `SameSite` protection. The cookie fix above resolves this too. If
you keep `localStorage`, the CSP in item 3 becomes the primary compensating
control.

---

## 5. The classification banner cannot mark the login page — P1

The feature is real and includes a **CUI** level. `server.js:124-135`:

```js
const CLASSIFICATION_LEVELS = [
  { id: 'unclassified', label: 'UNCLASSIFIED', color: '#008000', text: '#ffffff' },
  { id: 'cui',          label: 'CUI',          color: '#6f2c91', text: '#ffffff' },
  { id: 'confidential', label: 'CONFIDENTIAL', color: '#005ea8', text: '#ffffff' },
  { id: 'secret',       label: 'SECRET',       color: '#c8102e', text: '#ffffff' },
  { id: 'top-secret',   label: 'TOP SECRET',   color: '#ff8c00', text: '#000000' },
];
```

Caveats append after `//` (`classificationBanner()`, `server.js:877-885`), are
uppercased and validated against `CAVEAT_RE`, and max 60 characters. The banner
element lives in `<header>` (`public/index.html:85`), outside every view
container, so it is structurally present on `/`, `/admin`, `/login`, and
`/p/<slug>`. Rendering uses `textContent`, so the caveat has no injection path.
**Default is `enabled: false`** — you must turn it on.

### The gap

`GET /api/v1/settings` is **not a public path.** `publicAuthPaths()` at
`lib/auth-routes.js:115-133` lists `/meta`, `/auth/providers`, `/auth/setup`,
`/auth/login`, `/auth/oidc/start`, and `/auth/oidc/callback`. `/settings` is
absent, and its route sits behind `checkAuth`.

So on an unauthenticated `/login` load, the settings fetch returns 401 and the
banner is never painted from the server. The **only** thing that can mark the
login page is the `localStorage['tracker.settings']` replay at
`public/index.html:45-62`. Which means the page renders **unmarked** for:

| Situation | Marked? |
|---|---|
| First-ever visit, new browser or profile | **No** |
| Private/incognito window | **No** — the `localStorage` write is swallowed at `app.js:1165` |
| Cache cleared, new device, different browser | **No** |
| `GET /settings` failing for an authenticated user | **No** — `app.js:1171-1175` only `console.warn`s |
| Returning browser that previously signed in with the banner on | Yes |

The source comments at `public/index.html:41-43` acknowledge this: *"The very
first visit in a new browser has nothing cached and will still show that frame.
The banner is a visual aid, not access control; treat it as such."*

That is an honest disclaimer, and it is correct that a banner is not access
control. It is still very likely insufficient if your controls require a
marking on every page that displays or collects controlled data.

### Fix

Add `/settings` to `publicAuthPaths()`. The payload exposes only the accent
colour, the classification level, and the caveat — no project data, no user
data. This makes the banner authoritative on the login page for every visitor.

Then make the failure mode fail **closed**: `public/app.js:1168-1176` currently
swallows a settings error and renders unmarked with only a console warning. For
controlled data, a settings fetch failure should block rendering or display a
conservative default marking rather than silently showing nothing.

Consider also server-side injection of the banner into `index.html`, which
would remove the client-cache dependency entirely. Note this is a real
architectural change — `serveStatic` does no templating at all today.

One more detail: `public/styles.css:113-114` defaults the CSS custom properties
to `#008000` / `#fff`, which is UNCLASSIFIED green. The element is
`display: none` unless `body.hasClassBanner` is set, so this does not currently
produce a false marking — but it is a fragile default. Prefer a conspicuous
fallback over the least-sensitive one.

---

## 6. No structured logging and no secret redaction — P2

This repository has **no logging abstraction at all.** There is no `lib/log.js`
here — that module exists only on the internal branch, where it was also dead
code that nothing imported. Do not port it without reading the gap list at the
end of this item.

What runs today is bare `console` calls:

- `server.js:2590-2594` — per-request log. **Safe:** `pathname` has the query
  string already stripped at `:2582`, so the `?token=` redirect from item 4 does
  not reach stdout.
- `server.js:1255` — full stack traces to stdout on any 500.
- `lib/auth-routes.js:459` — bootstrap admin username only. Safe;
  `BOOTSTRAP_ADMIN_PASSWORD` is read at `:448` and never logged.

No secret redaction exists on any of these paths. Today the exposure is small
because so little is logged — but it means there is no safety net if anyone adds
a debug line during the migration, which is exactly when people do.

### Decisions

1. **Decide whether you need structured, redacting logs at all.** If your
   controls require audit logging of authentication events, none exists — there
   is no log line for a successful login, a failed login, a session revocation,
   or a permission denial. That is a bigger gap than redaction.
2. **Consider whether `server.js:1255` should emit stack traces to stdout in
   production.** In a controlled environment those go to CloudWatch and may
   contain request context.
3. **If you port the internal branch's `lib/log.js`, fix these first.** They were
   found by reading that implementation, and its test suite covers none of them:

   - **camelCase keys are not matched.** The pattern is
     `/\b(token|secret|...|code|...)\b/i`, and `\b` does not fire before a
     capital: `\bcode\b` does not match `authCode`. The snake_case forms in the
     list match, but **the camelCase names this codebase actually uses do not** —
     `clientSecret` (`lib/oidc.js:34`), `accessToken`, `refreshToken`, `idToken`.
     This is the sharpest gap.
   - **Session tokens slip under the length backstop.**
     `crypto.randomBytes(32).toString('base64url')` is 43 characters, below the
     64-character threshold. A raw session token logged under a benign key is not
     redacted. Same for `state` and `nonce` (32 chars) and the PKCE verifier
     (43). They are saved only by their key names matching.
   - **Redaction is one level deep.** `{ user: { access_token: '...' } }` passes
     through; the nested object is not a string, so the length rule does not
     catch it either, and it is then `JSON.stringify`d verbatim.
   - **Arrays pass through wholesale.**
   - **The message string is never redacted** — only the fields object is.
     `log('exchanged code ' + code)` leaks.
   - **Missing key names:** `apiKey`, `api_key`, `key`, `credential`, `passwd`,
     `pwd`, `private_key`, `salt`, `hash`, `sig`, `signature`.
   - **No `Error` or `Buffer` handling.** A `Buffer` serializes to
     `{"type":"Buffer","data":[...]}` — raw key material as a byte array.

---

## 7. World-readable state files — P2

**No file mode is set anywhere.** No `chmod`, no `umask`, no `mode:` option in
any write. Observed on disk:

```
data/tracker.db        -rw-r--r--   0644  world-readable
data/tracker.db-wal    -rw-r--r--   0644
data/registry.json     -rw-rw-r--   0664
data/                  drwxrwsr-x   2775
exports/               drwxrwsr-x   2775
```

`tracker.db` holds password hashes, session token hashes, OIDC identities, and
project memberships. On EKS this sits on the `tracker-data` PVC as uid/gid 1000
with `fsGroup: 1000`, so the practical exposure is limited to processes in the
pod — but defence in depth argues for `0600` on `tracker.db` and `0640` on the
JSON documents.

Set an explicit `mode` in `lib/storage.js` `writeFileAtomic` (`:63-72`) and on
the `mkdirSync` calls at `:76-77` and `:95-96`. `tracker.db` is created by
`node:sqlite`, so it needs an explicit `chmod` after `openDb`, or a restrictive
process `umask` set at startup.

### `exports/` needs a volume, or needs turning off

`writeExportsFor()` (`server.js:648-655`) writes `TRACKER.md`, `tasks.csv`, and
`risks.csv` on every project save. These are **derived files containing full
project content** — the same controlled data as `data/`, in plaintext.

`EXPORTS_DIR=/app/exports` is **not** backed by a volume in
the Helm Deployment (`helm/sortie`), so on Kubernetes those files land on the
container's writable layer — i.e. node ephemeral storage, with no
`ephemeral-storage` request or limit set. Controlled data on a shared node's
local disk, outside the encrypted PVC, with no quota.

Three options, and you should pick one deliberately:

1. Mount an `emptyDir` at `/app/exports`. Keeps exports working, keeps them off
   the writable layer, still unencrypted at rest unless the node's volumes are
   encrypted. Required anyway to enable `readOnlyRootFilesystem: true`.
2. Point `EXPORTS_DIR` at a subdirectory of the encrypted PVC. Encrypted at
   rest, at the cost of PVC space and write amplification on every save.
3. Disable export generation. The `/api/v1/projects/:slug/export` endpoint
   renders on demand, so the files on disk are a convenience rather than a
   requirement.

**Also fix the non-atomic write.** `server.js:661` claims `writeFileAtomic` is
used by `writeExportsFor`, but `:650-655` calls plain `fs.writeFileSync`
directly onto the live path. A crash mid-write leaves a truncated export. The
atomic helper exists at `server.js:665-674` — use it.

---

## 8. Authentication hardening — P2

**scrypt parameters are on the low side.** `lib/auth.js:12-15` uses N=16384
(2^14), r=8, p=1, 64-byte output, with a 128-bit random salt per password and
`timingSafeEqual` verification. Current OWASP guidance for scrypt is N=2^17 with
r=8, p=1. The encoding is self-describing (`scrypt$N$r$p$salt$hash`) and
verification reads N/r/p from the stored string, so **raising N is
backward-compatible** — existing hashes keep verifying with their original
parameters and re-hash on next password change.

Note `scryptSync` blocks the event loop for the duration of every login. Raising
N increases that. Measure it; consider the async `crypto.scrypt`.

**No rate limiting or account lockout exists anywhere.** `POST /auth/login`
(`lib/auth-routes.js:184-197`) can be called without limit. Password policy is
length-only: min 8, max 200 (`lib/auth.js:9-10`), no complexity requirement and
no breach-list check. If your controls require lockout thresholds, none of this
is implemented.

**The full raw IdP claims blob is persisted.** `lib/auth.js:265` stores
`JSON.stringify(profile)` into `oidc_identities.profile` — every claim the IdP
returned, verbatim. Whatever PII your IdP includes lands in `tracker.db`
indefinitely. Consider storing only the claims you use (`sub`, `email`, `name`,
`preferred_username`).

**PKCE verifiers and nonces are stored in plaintext** in `oidc_states`
(`lib/identity-sqlite.js:30-33`). Mitigated by a 10-minute TTL
(`lib/oidc.js:20`), single-use deletion on read (`:89-101`), and purging on
every session resolve. Acceptable as-is; recorded for completeness.

---

## 9. Two dead routes producing 404s — P3

`public/app.js:114` navigates to `/auth/login` on **any** API 401. That route
does not exist — `server.js:2586` aliases only `/auth/callback`, and the SPA
fallback list at `:2635-2640` covers `/`, `/admin`, `/login`, and `/p/<slug>`.
It falls through to `serveStatic` and 404s.

(A companion `/auth/logout` link exists only on the internal branch's
`public/index.html`; this repository does not have it. Logout correctly uses
`POST /api/v1/auth/logout` via `public/app.js:1303`.)

Practical effect: an expired session mid-use drops the user on a 404 page rather
than the login screen.

Fix by either routing `/auth/login` → `/login` and `/auth/logout` →
`POST /api/v1/auth/logout` in `requestHandler`, or by correcting the two
frontend references. The second is smaller. Note the frontend selector
regression test (`test/api.test.js:1039-1046`) only checks that `$('#id')`
references resolve to elements in `index.html`; it will not catch a bad route.

---

## Verification

```sh
npm test
```

Expect **192 passing** before you start. Item 2 requires updating
`test/auth.test.js:272-301`. Items 3, 5, and 7 warrant new tests —
`test/auth.test.js` is the required home for anything auth-related per
`AGENTS.md`, and `test/api.test.js` holds the classification-banner assertions
at `:1858-1946`.

Then verify the egress lockdown empirically:

```sh
# Should return ZERO hits after item 1 and item 2.
grep -rnE 'https?://(fonts\.(googleapis|gstatic)\.com|github\.com|api\.github\.com)' \
  public/ lib/ server.js

# Confirm the fonts are actually vendored.
find public -name '*.woff2' | head

# Confirm security headers are present on every response path.
for p in / /app.js /healthz /openapi.yaml /api/v1/meta; do
  echo "--- $p"
  curl -sI "http://127.0.0.1:4173$p" | grep -iE 'content-security|strict-transport|x-content-type|x-frame|referrer-policy'
done
```

The strongest end-to-end check is to run the container with **no route to the
internet** and confirm the UI renders correctly, with a marked banner, and with
a clean browser devtools network panel — no failed requests, no pending
requests. Do this in a fresh browser profile, since a warm
`localStorage['tracker.settings']` will mask the item 5 gap.

Finally, document whichever items you consciously accept rather than fix. An
accepted risk with a written rationale is a different finding from an unnoticed
one.
