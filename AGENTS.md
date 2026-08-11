# Sorties agent guide

## Repository role

This personal repository (`ausbru87/sortie`) is the canonical source for the
Sorties product. Application behavior must be implemented and tested here
first. Keep the application deployment-neutral.

The downstream `coder-internal/sortie` repository consumes personal `main`
through an automated sync pull request. It may add only organization-specific
packaging and deployment integration, currently the Vercel entrypoint, Neon
persistence adapters, GitHub Actions, and internal diagnostics. Do not develop
general product functionality only in the downstream repository.

## Product language

Use the Sorties vocabulary in user-facing copy:

- Project: Sortie
- Task: Objective
- Subtask: Check
- Workstream: Track
- Milestone: Waypoint
- Risk: Hazard

API paths and stored field names retain their existing `project`, `task`,
`subtask`, `workstream`, `milestone`, and `risk` names for compatibility unless
a deliberate migration is designed and tested.

## Runtime architecture

- `server.js` is the deployment-neutral application runtime. It exports
  `init()` and `requestHandler`, and starts an HTTP listener for containers.
- `lib/storage.js` defines the asynchronous document-store contract. Personal
  Docker/Kubernetes deployments default to filesystem JSON under `DATA_DIR`.
- `lib/db.js` defines the asynchronous identity-store contract. Personal
  deployments default to SQLite through `lib/identity-sqlite.js`.
- Adapter injection uses `SORTIE_DOCUMENT_STORE` and
  `SORTIE_IDENTITY_STORE`. See `docs/deployment-adapters.md`.
- Personal deployments target Docker Compose or Kubernetes with persistent
  storage and one writer. Never add Vercel or Neon dependencies here.

Login accounts and assignees are related but stored differently: users live in
the identity store, while manually registered non-user assignees live in the
`people` document. The API presents their union, so password and OIDC users are
automatically selectable as assignees by display name.

## Development workflow

1. Start from personal `main` and implement product changes here.
2. Add regression coverage. Run `npm test` before pushing.
3. Push the completed personal change to `ausbru87/sortie`.
4. Trigger the downstream `Sync personal upstream` workflow. It creates or
   updates `sync/personal-main` and opens a pull request against internal
   `main`.
5. Let downstream CI pass before merging. A successful CI run on internal
   `main` triggers the Vercel production deployment.

Do not copy ephemeral SQLite or JSON state into serverless deployments. Do not
place organization credentials, Vercel configuration, or internal-only code in
this repository.

## Verification

- Run all tests with `npm test`.
- Keep frontend JavaScript selectors consistent with `public/index.html`; the
  PWA regression suite checks statically wired element IDs.
- Authentication, OIDC provisioning, ACLs, and assignee behavior require tests
  in `test/auth.test.js`.
- Preserve backward compatibility for API and persisted document shapes.
