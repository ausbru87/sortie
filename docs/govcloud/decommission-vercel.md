# Runbook 1 — decommission the Vercel/Neon overlay

Strips every Vercel and Neon artifact and collapses the two-repository split
into one. Almost entirely subtractive: no new application code, no data
migration. There is **no production data to preserve** — do not write an export
script.

Work the steps in order. Steps 3 and 4 each contain a same-commit constraint
that breaks CI if you split them.

---

## Step 0 — delete the working-tree secrets

`.vercel/` is gitignored and has **never been committed** (`git log --all --
'.vercel/*'` is empty), so there is no history to rewrite. But it exists on
disk and needs to go.

`.vercel/.env.production.local` contains live values for:

- the Neon Postgres password, repeated across `POSTGRES_URL`, `DATABASE_URL`,
  `DATABASE_URL_UNPOOLED`, `POSTGRES_URL_NON_POOLING`, `POSTGRES_URL_NO_SSL`,
  `PGPASSWORD`, and `POSTGRES_PASSWORD` — including a **non-TLS** variant
- `VERCEL_OIDC_TOKEN`, a Vercel-issued RS256 workload-identity JWT

`OIDC_CLIENT_SECRET` and `SESSION_SECRET` are present but **empty**. No Okta or
IdP credential rotation is required.

Both live credentials are scoped to resources you are deleting, so tearing down
the Neon database and the Vercel project retires them. No third-party
coordination needed.

`.vercel/output/` also holds a complete second copy of the application,
including a real `data/tracker.db` with authentication and session state, plus a
vendored `node_modules/@neondatabase/serverless`.

```sh
# 1. Add .vercel to .dockerignore FIRST — see the note below.
# 2. Then remove it.
rm -rf .vercel
```

**Why `.dockerignore` first.** `.dockerignore` does not list `.vercel`, so that
directory — secrets, `tracker.db`, and all — is uploaded into every Docker build
context today. The `Dockerfile` uses an explicit `COPY` allowlist so none of it
reaches the final image, but it is exposed to any `RUN` step or `COPY . .` that
gets added later. Add the entry even though you are about to delete the
directory; it prevents the same class of mistake recurring.

Then tear down the cloud resources:

- Delete the Vercel project (`codercom` team, project `sortie`).
- Delete the Neon database. Note its host is
  `ep-frosty-frost-...us-east-1.aws.neon.tech` — **commercial AWS us-east-1, not
  GovCloud.** If anything real ever reached it, treat that as a data-location
  finding independent of this migration.
- Archive `coder-internal/sortie` on GitHub.
- Revoke the `SYNC_PR_TOKEN`, `VERCEL_TOKEN`, `VERCEL_ORG_ID`, and
  `VERCEL_PROJECT_ID` repository secrets.

---

## Step 1 — delete whole files and directories

```sh
git rm -r api vercel.json deploy/vercel test/vercel-adapters.test.js \
         .github/workflows/deploy-vercel.yml \
         .github/workflows/sync-personal.yml \
         docs/internal-deployment.md
```

| Path | Why |
|---|---|
| `api/index.js` | Vercel serverless entrypoint. Nothing else in the repo imports it. |
| `vercel.json` | Vercel routing and `includeFiles` config. |
| `deploy/vercel/document-store.js` | Neon `kv_documents` document adapter. |
| `deploy/vercel/identity-store.js` | Neon identity adapter, including the `?`→`$n` placeholder translator. |
| `deploy/vercel/retry.js` | Transient-Neon-connection retry helper. Reachable only from the two adapters. |
| `test/vercel-adapters.test.js` | Tests only the three files above. Zero coupling to `server.js`, `lib/`, auth, or any HTTP surface. |
| `.github/workflows/deploy-vercel.yml` | The Vercel production deploy job. |
| `.github/workflows/sync-personal.yml` | Downstream sync. Meaningless with one repository. Has never successfully run — the organization blocks PR creation by the Actions bot and the `SYNC_PR_TOKEN` workaround is unset or expired. |
| `docs/internal-deployment.md` | Entirely about the `coder-internal` ↔ Vercel/Neon overlay. |

**Deleting `test/vercel-adapters.test.js` leaves the adapter injection contract
with no test coverage at all.** It was the only exercise of the
`ensureReady/getDoc/putDoc/listKeys/delDoc` and `ensureReady/all/get/run/close`
interfaces. If you keep the contract (see the index), consider a small fake
adapter test to replace it.

Also consider, if you are committing to EKS as the only target:

```sh
git rm -r deploy/serverless   # Cloud Run YAML + ECS Fargate task definition
```

These are not Vercel/Neon, just other deploy targets. `deploy/README.md` and
`README.md` reference them; clean those up if you remove them.

---

## Step 2 — trim partial files

**`.github/workflows/ci.yml`** — delete the last step, lines 22-26:

```yaml
      - name: Validate Vercel entrypoint and adapters
        run: |
          node --check api/index.js
          node --check deploy/vercel/document-store.js
          node --check deploy/vercel/identity-store.js
```

Lines 1-21 (checkout, setup-node 22, `npm ci`, `npm test`) stay.

**`.gitignore`** — remove the duplicated `.vercel/` at lines 9 and 23 and the
`# Vercel CLI local link` comment at line 22.

**`.dockerignore`** — add `.vercel` (per step 0). Consider also adding `api`,
`vercel.json`, `package-lock.json`, and `AGENTS.md`, none of which are currently
excluded.

**`server.js:647`** — stale comment, now false:

```js
// On the postgres backend this is a no-op: there is no writable local disk.
```

**`server.js`** — four `storage.BACKEND` branches become constant-true once fs
is the only shipped backend: lines 649, 1210, 1550, 2670. Harmless, and they
remain correct if someone injects a custom adapter. Leave them unless you are
also dropping the contract.

---

## Step 3 — remove the Neon dependency ⚠️ same-commit constraint

```sh
# Both of these, in ONE commit:
#   1. delete the "@neondatabase/serverless" line from package.json
#   2. regenerate the lockfile
npm install --package-lock-only
```

`npm ci` **hard-fails** when `package.json` and `package-lock.json` disagree.
Removing the dependency without regenerating the lock breaks CI immediately.

All 146 lines of `package-lock.json` are Neon-derived — `@neondatabase/*`,
`@types/node`, `@types/pg`, `pg-*`, `postgres-array`, `postgres-bytea`,
`postgres-date`, `postgres-interval`, `postgres-range`, `undici-types`. After
removal it collapses to the root entry. **Regenerate; do not hand-edit.**

Removing this restores the project's stated zero-runtime-dependency property.
It has **no effect on the built image** — the `Dockerfile` runs no install step.

Keep `"engines": { "node": "22.x" }`. It is documented as a Vercel runtime pin,
but Node 22.5+ is genuinely required for `node:sqlite` in
`lib/identity-sqlite.js`.

Keep the `db:init` script. It is not Vercel-specific — it calls
`storage.ensureReady()`, which on the fs backend just creates directories. Only
its `README.md` documentation is Postgres-specific.

---

## Step 4 — delete the files and the CI step together ⚠️ same-commit constraint

`ci.yml` lines 22-26 run `node --check` against `api/index.js` and both
`deploy/vercel/*` adapters. `node --check` on a missing path exits non-zero, so
**CI fails on the first commit that deletes those files** unless step 2's edit
lands in the same commit as step 1's deletions.

Simplest safe approach: make steps 1 through 3 a single commit.

---

## Step 5 — rewrite `AGENTS.md`

This is the highest-value documentation change in the runbook, because it is the
first file the next agent reads and it currently gives instructions that are
actively wrong for the new world.

Delete:

- **lines 5-13** — the repository-role section naming `ausbru87/sortie` as
  canonical and `coder-internal/sortie` as a downstream overlay consuming it
  through an automated sync PR
- **line 41** — *"Never add Vercel or Neon dependencies here"* (now trivially
  true)
- **lines 48-61** — the five-step personal → downstream → Vercel workflow
- **lines 72-78** — the entire `## Coder-internal overlay` section, which also
  names `SESSION_SECRET` and `APP_BASE_URL`, neither of which any code reads

Keep, and keep binding:

- **lines 15-29** — the product vocabulary (Sortie / Objective / Check / Track /
  Waypoint / Hazard) and the rule that API paths and stored field names retain
  `project`/`task`/`subtask`/etc. for compatibility
- **lines 30-46** — runtime architecture, minus the Vercel references
- **lines 63-71** — verification requirements, particularly *"Authentication,
  OIDC provisioning, ACLs, and assignee behavior require tests in
  `test/auth.test.js`"* and the frontend selector rule

Replace the deleted parts with: one repository, container deployment to GovCloud
EKS, single writer, controlled data. Point at `docs/govcloud/`.

---

## Step 6 — correct `README.md`

Delete outright:

| Lines | Section |
|---|---|
| 90-95 | `### Vercel + Okta: Deployment Protection` |
| 131-137 | `### On Vercel` (DEBUG in Vercel settings, `vercel logs`) |
| 174-223 | `## Deploying to Vercel` in full |

Within that last block, note that **lines 176-188 document backend selection
logic that does not exist in the code.** The `STORAGE=fs` / `STORAGE=postgres` /
`POSTGRES_URL` table describes a previous design. `grep -rn 'STORAGE\|POSTGRES'
lib/ server.js` finds only the `SORTIE_*_STORE` variable names. Delete the
table rather than trying to adapt it. Same for `STORAGE=fs` in the debug example
at line 127 and "with fs and Postgres backends" at line 197.

Lines 215-223, the `### Known limitation: no cross-document atomicity` section,
is a Neon-row-per-document caveat. It does not describe fs semantics. Delete it.

**Lines 44-95, the `## Authentication (Okta SSO)` section, should be deleted
outright, not trimmed.** Okta is not part of the target architecture — GovCloud
uses **Keycloak** and the homelab uses **Authelia**, both of which are already
supported providers. The section is also inverted rather than merely stale, so
there is nothing worth salvaging.

Replace it with an accurate short section describing what the code does:
sessions are opaque random tokens stored as SHA-256 hashes with a 14-day TTL,
sent as `Authorization: Bearer` — **not** HS256 JWT cookies with an 8-hour TTL,
and there is no `sortie_session` cookie. `/auth/me`, `GET /auth/login`, and
`/auth/logout` are not real routes. `SESSION_SECRET`, `APP_BASE_URL`,
`AUTH_ALLOWED_DOMAINS`, and `AUTH_ALLOWED_GROUPS` are **read by no code** —
do not document them as if group enforcement works, because it does not.

Keep the accurate OIDC material at lines 390-418 and the env-var rows at
490-494, minus the GitHub aliases if you removed that provider in runbook 2.

Also fix line 169, which attributes OIDC discovery and callback handling to
`lib/auth.js`. Those live in `lib/oidc.js` and `lib/auth-routes.js`;
`lib/auth.js` is password hashing and user/session CRUD.

And line 509-510, which claims *"Nothing else calls the internet"* after the
Google Fonts note. False — see runbook 2.

---

## Step 7 — smaller documentation cleanups

- **`docs/deployment-adapters.md`** lines 27-28 reference "serverless
  downstreams." Lines 23-24, about adapters translating numbered parameters,
  are now vestigial: the Neon adapter was the only one that ever did.
- **`deploy/README.md`** — the AWS content targets ECS Fargate with EFS, not
  EKS. Note if you keep it that **SQLite on NFS is a known hazard**, so EFS is
  not a safe substitute for EBS here despite relaxing the AZ-binding problem.
  Three OIDC references go stale.
- **`Dockerfile:2`** and **`docker-compose.yml:2`** mention serverless
  platforms. Comments only.

---

## Verification

```sh
npm test
```

**243 passing, 0 failing.** No test outside the deleted file references Neon,
Vercel, or the `SORTIE_*_STORE` variables — the remaining three suites only read
`process.env.DEBUG` and spread `process.env` into child processes.

Then confirm no residue:

```sh
# Expect zero hits outside docs/govcloud/ and historical notes.
grep -rniE 'vercel|neon|POSTGRES_URL|kv_documents|coder-internal' \
  --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=govcloud .

# Expect only the generic contract in lib/storage.js and lib/db.js.
grep -rn 'SORTIE_DOCUMENT_STORE\|SORTIE_IDENTITY_STORE' \
  --exclude-dir=node_modules --exclude-dir=.git .

# Confirm zero runtime dependencies.
node -e "const p=require('./package.json');console.log(p.dependencies||'none')"

# Confirm the secrets are gone.
test -e .vercel && echo 'STILL PRESENT' || echo 'removed'
```

Finally, confirm the image still builds and starts, since you removed a
dependency and touched `.dockerignore`:

```sh
docker build -t project-tracker:local .
docker run --rm -p 4173:4173 project-tracker:local &
sleep 3 && curl -fsS http://127.0.0.1:4173/healthz && echo OK
```
