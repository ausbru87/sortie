# Runbook 1 — retire the downstream deployment

**Personal `main` is already clean.** This repository has never contained the
Vercel or Neon code. There is nothing to strip out.

Verified against `origin/main`: `api/index.js`, `vercel.json`, `deploy/vercel/`,
`test/vercel-adapters.test.js`, `docs/internal-deployment.md`, and both Vercel
GitHub Actions workflows are **absent**. `package.json` has **no `dependencies`
block at all** — `@neondatabase/serverless` was never here. The two-repository
discipline in `AGENTS.md` worked: every Vercel and Neon artifact lived only in
`coder-internal/sortie`, and archiving that repository disposes of all of it.

So this runbook is short. It is about tearing down cloud resources and fixing
the handful of things on *this* repository that still assume a downstream exists.

---

## Step 1 — delete the working-tree secrets

If you are working from a checkout that has both remotes, `.vercel/` may exist
on disk. It is gitignored (`.gitignore:9`) and **has never been committed** —
`git log --all -- '.vercel/*'` is empty — so there is no history to rewrite.

`.vercel/.env.production.local` contains live values for the Neon Postgres
password, repeated across `POSTGRES_URL`, `DATABASE_URL`,
`DATABASE_URL_UNPOOLED`, `POSTGRES_URL_NON_POOLING`, `POSTGRES_URL_NO_SSL`,
`PGPASSWORD`, and `POSTGRES_PASSWORD` — including a **non-TLS** variant — plus a
`VERCEL_OIDC_TOKEN` workload-identity JWT.

`OIDC_CLIENT_SECRET` and `SESSION_SECRET` are present but **empty**. No IdP
credential rotation is required.

`.vercel/output/` also holds a complete second copy of the application including
a real `data/tracker.db` with authentication and session state.

```sh
rm -rf .vercel
```

Both live credentials are scoped to resources you are deleting, so the teardown
in step 2 retires them. No third-party coordination needed.

---

## Step 2 — tear down the cloud resources

- **Delete the Vercel project** (`codercom` team, project `sortie`). This also
  invalidates the `VERCEL_OIDC_TOKEN`.
- **Delete the Neon database.** Note its host was
  `ep-frosty-frost-...us-east-1.aws.neon.tech` — **commercial AWS us-east-1, not
  GovCloud.** If anything real ever reached it, that is a data-location finding
  worth recording independently of this migration.
- **Archive `coder-internal/sortie`.** This is what actually disposes of the
  Vercel overlay code, the Neon adapters, and the `sync-personal.yml` workflow.
- **Revoke the repository secrets** on that repo: `SYNC_PR_TOKEN`,
  `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`.

There is **no data to migrate.** Do not write an export script.

---

## Step 3 — rewrite `AGENTS.md` ✅ done

`AGENTS.md` now describes a single repository, container deployment (including
GovCloud EKS), Keycloak/Authelia OIDC, and points at `docs/govcloud/`. The
downstream sync / Vercel workflow language is gone. Product vocabulary,
runtime architecture, and verification rules remain binding.

---

## Step 4 — add CI ✅ done

`.github/workflows/ci.yml` runs `npm test` on pull requests and pushes to
`main`. No `npm ci` — there are no package dependencies. Container
build-and-push for GovCloud is still covered in runbook 3 step 1.

---

## Step 5 — small cleanups on this repository

**`.dockerignore`** does not exclude `.vercel`. The directory should be gone
after step 1, but add the entry anyway so a stray CLI invocation cannot
reintroduce a secret into the build context. Consider also `AGENTS.md` and
`package-lock.json`.

**`.gitignore:9`** keeps `.vercel/`. Harmless to leave; harmless to remove.

**`package-lock.json`** describes an empty dependency set. It can stay — but
note it is now vestigial, since `package.json` has no `dependencies` and the
Dockerfile runs no install step.

**`deploy/serverless/`** holds `cloud-run.yaml` (GCP Knative) and
`ecs-task-definition.json` (ECS Fargate + EFS). Neither is Vercel-related, but
both are non-EKS targets. If you drop them, also clean up the references in
`deploy/README.md` and `README.md`'s deployment table.

If you keep the ECS definition as a fallback, record that **SQLite over NFS has
known locking hazards**, so the EFS mount it specifies is not a safe substitute
for an EBS volume. `tracker.db` holds all authentication state.

**`README.md`** — Deployment section now names GovCloud EKS and points at
`docs/govcloud/`. The Google Fonts / "nothing else calls the internet" claim
is still wrong; that fix belongs in runbook 2 item 2.

**`docs/deployment-adapters.md`** — rewritten for a single-repo container
deployment. Adapter injection contracts remain; "serverless downstream"
language is gone.

---

## Verification

```sh
npm test
```

**Expect 192 passing, 0 failing** on this repository (`test/api.test.js` and
`test/auth.test.js`). If you have seen a count of 243 quoted anywhere, that was
measured on the internal branch, which also carried `test/log.test.js` and
`test/vercel-adapters.test.js`.

Confirm the repository is clean:

```sh
# Expect zero hits outside docs/govcloud/.
grep -rniE 'vercel|neon|POSTGRES_URL|kv_documents|coder-internal' \
  --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=govcloud .

# Expect no dependencies.
node -e "console.log(require('./package.json').dependencies || 'none')"

# Expect the secrets to be gone.
test -e .vercel && echo 'STILL PRESENT' || echo removed
```

And confirm the image still builds and serves:

```sh
docker build -f docker/Dockerfile -t sortie:local .
docker run --rm -d -p 4173:4173 --name pt-check sortie:local
sleep 3 && curl -fsS http://127.0.0.1:4173/healthz && echo OK
docker rm -f pt-check
```
