# Sorties agent guide

## Repository role

This repository (`ausbru87/sortie`) is the single source for the Sorties
product. There is no downstream overlay repository. Implement and test
application behavior here.

Primary deployment target is a long-lived Node 22.5+ container with a
persistent volume and exactly one writer — Docker Compose locally
(`docker/`), Kubernetes via Helm (`helm/sortie/`, including AWS GovCloud
EKS) in production. See `docs/govcloud/` for the GovCloud migration
runbooks. Do not add Vercel or Neon dependencies.

OIDC providers in use: Keycloak (GovCloud) and Authelia (homelab). Both are
already supported in `lib/oidc.js`. Prefer naming the configured provider over
a generic "SSO" label when the UI can detect it.

## Product language

Use the Sorties vocabulary in user-facing copy:

- Project: Sortie
- Task: Objective
- Subtask: Check
- Workstream: Track
- Milestone: Waypoint
- Risk: Hazard
- Personal backlog / inbox: Ready Room (per-user space; not a shared sortie)

API paths and stored field names retain their existing `project`, `task`,
`subtask`, `workstream`, `milestone`, and `risk` names for compatibility unless
a deliberate migration is designed and tested.

## Runtime architecture

- `server.js` is the application runtime. It exports `init()` and
  `requestHandler`, and starts an HTTP listener for containers.
- `lib/storage.js` defines the asynchronous document-store contract. Default
  is filesystem JSON under `DATA_DIR`.
- `lib/db.js` defines the asynchronous identity-store contract. Default is
  SQLite through `lib/identity-sqlite.js`.
- Optional adapter injection uses `SORTIE_DOCUMENT_STORE` and
  `SORTIE_IDENTITY_STORE`. See `docs/deployment-adapters.md`. Keep the
  contracts; do not reintroduce serverless-ephemeral storage adapters.
- Deployments use a persistent volume and one writer. In-process write locks
  and SQLite both require that.

Login accounts and assignees are related but stored differently: users live in
the identity store, while manually registered non-user assignees live in the
`people` document. The API presents their union, so password and OIDC users are
automatically selectable as assignees by display name.

## Prototyping phase

We are prototyping: try ideas, break things, and see what the operator likes.
Prefer speed and visible iteration over polish-first process. Local Docker on
aquarius is the sandbox; do not treat every change as production-hardening.

When we go live (homelab + GovCloud for real), we will leave this mode —
stricter review, compatibility, and deploy discipline. Until then: go fast,
ship experiments, and refine from feedback.

## Development workflow

1. Branch from `main` (or work on `main` for small changes).
2. Implement the change and add regression coverage.
3. Run `npm test` before pushing.
4. Push and open a pull request against `main` when review is needed.
5. CI runs `npm test` on pull requests and on pushes to `main`.

Do not commit secrets, live `.vercel/` output, or ephemeral SQLite/JSON state
from a personal checkout.

## Verification

- Run all tests with `npm test`.
- Keep frontend JavaScript selectors consistent with `public/index.html`; the
  PWA regression suite checks statically wired element IDs.
- Authentication, OIDC provisioning, ACLs, and assignee behavior require tests
  in `test/auth.test.js`.
- Preserve backward compatibility for API and persisted document shapes.
