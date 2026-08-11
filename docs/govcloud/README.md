# AWS GovCloud migration

This directory is the handoff package for moving Sorties off Vercel and onto
AWS GovCloud EKS as a container. It is written to be executed by an agent
working inside the GovCloud environment, with no access to the conversation
that produced it.

Read this file first, then work the three runbooks in order.

| Order | Runbook | What it does |
|---|---|---|
| 1 | [`decommission-vercel.md`](decommission-vercel.md) | Strips the Vercel/Neon overlay and collapses to one repository. Purely subtractive. |
| 2 | [`controlled-data-hardening.md`](controlled-data-hardening.md) | Closes the egress, marking, logging, and file-permission gaps that matter for controlled data. Application code changes. |
| 3 | [`eks-deployment.md`](eks-deployment.md) | Builds the image, fixes the Kubernetes manifests, and deploys. |

Hardening comes before deployment on purpose. Several of its items change the
manifests (`readOnlyRootFilesystem`, the `exports/` mount, secret handling), and
one of them — the session token in a redirect URL — is made materially worse by
turning on ALB access logging, which the deployment runbook does.

## Decisions already made

**The Vercel deployment and the `coder-internal/sortie` repository are being
decommissioned.** There is no production data to migrate. Do not write a data
export script; do not attempt to preserve the Neon database.

**`ausbru87/sortie` becomes the single repository.** The two-repo
canonical/downstream split, the `sync-personal.yml` automation, and the
"keep the app deployment-neutral" constraint all end. `AGENTS.md` still
describes that split and is wrong until updated — see the decommission runbook.

**Target is AWS GovCloud EKS**, using the existing `deploy/k8s/` manifests as a
starting point. Not Fargate, not Cloud Run, not Lambda. The application is a
long-lived Node 22.5+ process with a persistent volume and exactly one writer.

**This deployment will hold controlled data.** That is the premise behind
runbook 2. If that premise changes, runbook 2 is the part to revisit.

**Okta is gone. The IdP is Keycloak in GovCloud and Authelia in the homelab.**
Both are already first-class providers in `lib/oidc.js` — `displayNameFor()`
returns `Keycloak` and `Authelia`, and `detectProvider()` recognizes `/realms/`
in an issuer for Keycloak and `authelia` in the hostname. Okta was never in the
catalog, which is why the login button currently reads "Continue with SSO"
rather than naming the provider. Delete Okta references as you find them; do not
port them.

The medium-term intent is for OIDC to be **configured in the application by an
admin** rather than through environment variables, so one image serves both
deployments. That work is not built yet — see the last section of this file.

## Why the container path is the right one

Serverless forced real compromises into this application, and undoing them is
a simplification rather than a rewrite:

- `withLock()` is an in-process mutex. On Vercel, with many concurrent function
  instances, it was decorative. On a single container it actually works.
- The "no cross-document atomicity" limitation documented in `README.md` was a
  consequence of each document being a separate Neon row with no transaction
  around multi-document writes.
- Retrying transient Neon cold starts was an entire bug class that does not
  exist for a process with a local volume.
- The application's own `README.md` already said it: *"Native FaaS needs a
  storage rewrite — use a container platform with a volume instead."*

`Dockerfile`, `docker-compose.yml`, and `deploy/k8s/` already exist and are
first-class. The container path is not new work.

## What to keep

Keep the storage and identity **adapter contracts** —
`SORTIE_DOCUMENT_STORE` / `SORTIE_IDENTITY_STORE`, documented in
[`../deployment-adapters.md`](../deployment-adapters.md). Delete only the
Vercel/Neon *implementations* of them.

The contracts are what make this migration cheap, and they are the path to
managed Postgres later if a single EBS volume stops being acceptable — for
example if you need more than one replica or managed point-in-time recovery.
`lib/storage.js` and `lib/db.js` contain no Postgres-specific code at all; they
are generic loaders.

One caveat to record as an accepted risk or close deliberately: those loaders
`require()` an arbitrary path taken from an environment variable. Setting
`SORTIE_DOCUMENT_STORE=/tmp/anything.js` in the pod environment loads and
executes that file. In a regulated single-target deployment this is an
unnecessary arbitrary-code-load primitive. Either accept it explicitly, or
reduce `lib/storage.js:120-131` and `lib/db.js:10-21` to a direct `require` and
drop the contract.

## Ground truth about the application

Verified against the code at the time of writing, because several existing
documents are wrong:

- **Authentication is one layer, not two.** Everything lives under
  `/api/v1/auth/*`: `lib/auth.js` (local users, password hashing, sessions),
  `lib/oidc.js` (OIDC/OAuth2), `lib/auth-routes.js` (handlers). The login UI is
  the `/login` view in `public/index.html`, rendered by `renderLogin()` in
  `public/app.js`.
- **`README.md` lines 44-95 describe an authentication layer that does not
  exist.** It documents `SESSION_SECRET`, an HS256 JWT cookie named
  `sortie_session` with an 8-hour TTL, `/auth/me`, and `GET /auth/login`. In
  reality sessions are opaque random tokens stored as SHA-256 hashes in
  `tracker.db`, sent as `Authorization: Bearer`, with a 14-day TTL. There is no
  cookie by that name anywhere in the tree. That section also documents
  `AUTH_ALLOWED_DOMAINS` and `AUTH_ALLOWED_GROUPS` as working group
  enforcement; **no code reads either variable.** Do not rely on that section,
  and do not assume group-based access restriction is in effect.
- **`/auth/login` and `/auth/logout` are dead routes.** `public/app.js:114`
  navigates to `/auth/login` whenever an API call returns 401, and
  `public/index.html:131` links `/auth/logout`. Neither is routed —
  `server.js:2586` aliases only `/auth/callback`. Both 404. An expired session
  mid-use therefore lands the user on a 404 page. Worth fixing while you are
  in here; it is a two-line change in `requestHandler`.
- **`lib/log.js` is dead code.** Nothing imports it. The secret-redaction
  behaviour documented at length in `README.md:96-172` guards zero log lines
  today. See runbook 2.
- The application has **no runtime dependencies** once
  `@neondatabase/serverless` is removed, and the `Dockerfile` installs nothing
  — it copies an explicit allowlist of files. The Neon package was never in the
  runtime image.

## Verification baseline

Before changing anything, establish the baseline:

```sh
npm test
```

Expect **243 passing, 0 failing** (`node --test test/*.test.js`, no
dependencies). Every runbook here ends by returning to this command. If the
baseline does not reproduce, stop and find out why before proceeding.

Note that `uitest/` is a separate manual Playwright package that does not run
in CI, and `mcp/` has its own dependencies and its own test suite. Neither is
covered by `npm test`.

## What is verified versus what needs checking in-environment

Everything stated about the contents of this repository was read from the code
and is accurate as of this writing. Line numbers may drift as you edit.

Everything about AWS GovCloud specifics — available instance types, EBS volume
types, ACM certificate ARNs, KMS key policies, approved base images, whether
the AWS Load Balancer Controller and EBS CSI driver are installed on your
cluster, and which TLS policies are FIPS-validated in your region — **must be
verified from inside the environment.** The runbooks flag these inline. They
were written without GovCloud access and name the shape of what you need, not
values you can copy.

## Deferred: admin-configurable OIDC

Not built. Env-var OIDC configuration works today and is what runbook 3 step 5
deploys, so this is an improvement rather than a blocker.

The intent is that an instance admin configures the IdP connection from
`/admin` — pick the provider, enter issuer, client ID, and client secret — so one
image serves both the Keycloak deployment and the Authelia homelab without
per-environment environment variables. Alongside it, the `/login` page should
render a single branded provider button and hide the username/password form
whenever an SSO provider is configured. Password authentication **stays in the
code**, hidden rather than removed, because the homelab distribution may run
without an IdP at all.

Design notes from the exploration that produced these runbooks:

- `lib/auth-routes.js:20` already exports a `reloadOidcConfig(env)` that nothing
  calls. The config lives in a mutable closure variable (`:18`), so making it
  dynamic is a small change.
- Store the config in its **own document**, not the existing `settings`
  document. `GET /api/v1/settings` is read without admin rights (and runbook 2
  item 5 recommends making it fully public so the classification banner can paint
  on the login page), so a client secret must not live there.
- Environment variables should win over stored config, whole-config rather than
  per-field. That keeps runbook 3 working unchanged and preserves an escape hatch
  if a stored config locks everyone out.
- Provide a config test endpoint that runs `oidc.discover(issuer)` before saving.
  Without it, one bad issuer plus a hidden password form means nobody can sign
  in. `API_TOKEN` remains a working bypass either way.
- `getProviders()` at `lib/auth-routes.js:137-149` has a literal `if (true)`
  around the password provider — that is the seam for hiding it.
- The client secret would then sit in the document store. On this deployment
  that is an encrypted EBS volume, which is probably sufficient; decide
  deliberately and record it.
- The frontend selector regression test (`test/api.test.js:1039-1046`) fails if
  `app.js` references an element ID absent from `index.html`. Removing the
  password form means removing its `$('#loginForm')`, `$('#loginError')`,
  `$('#loginUsername')`, `$('#loginPassword')`, and `$('#loginSubmit')`
  references in the same change.
- `AGENTS.md` requires auth changes to be covered in `test/auth.test.js`. Note
  that moving config out of env would let the OIDC end-to-end test use the normal
  `startServer()` helper instead of inlining its own spawn, which it currently
  does only because `OIDC_REDIRECT_URI` must be known before the process starts.
