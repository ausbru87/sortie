# Project Tracker API (v1)

Base path: **`/api/v1`**. The machine-readable spec is [`openapi.yaml`](../openapi.yaml),
also served by a running instance at `GET /openapi.yaml`.

Everything speaks JSON except `GET /projects/{slug}/export`, which returns text.

- [Concepts](#concepts)
- [Authentication](#authentication)
- [Errors](#errors)
- [Concurrency and ETags](#concurrency-and-etags)
- [Endpoints](#endpoints)
- [Object shapes](#object-shapes)
- [Configuration](#configuration)
- [Recipes](#recipes)
- [Migrating from the unversioned API](#migrating-from-the-unversioned-api)

## Concepts

A **project** has a `slug` (derived from its name, `^[a-z0-9]+(?:-[a-z0-9]+)*$`) and
owns four collections:

| Collection | Id prefix | Purpose |
|---|---|---|
| `tasks` | `T` | The work. References one workstream and one milestone. |
| `risks` | `R` | Risk register. |
| `workstreams` | `WS` | Grouping for tasks. |
| `milestones` | `M` | Dated checkpoints. |

Subtasks live inside a task and get `ST` ids.

The **project document** — all four collections plus `meta` — is the unit of
atomicity. Every mutation rewrites it as a whole, under a per-project lock.

Ids are **server-owned, monotonic, and never reused**. Sending `id` in a request
body is ignored.

## Authentication

Off by default (open instance). Auth becomes required when any of these is true:

- `API_TOKEN` is set (legacy shared bearer),
- at least one user exists in `data/tracker.db`,
- `AUTH_REQUIRED=1`.

Every protected `/api/v1/**` request then needs:

```
Authorization: Bearer <token>
```

The bearer may be either:

1. **A user session** from `POST /auth/login`, `POST /auth/setup`, or OIDC callback, or
2. **The legacy `API_TOKEN`**, which acts as an instance admin (useful for MCP / automation).

Public without a credential: `GET /healthz`, `GET /meta`, and `/auth/providers`,
`/auth/setup`, `/auth/login`, `/auth/oidc/*`.

- Missing or malformed header → `401 unauthorized` (with a `WWW-Authenticate` challenge).
- Present but wrong → `403 forbidden`.
- `GET /healthz` is **always open** so a container probe needs no credential.

### Multi-user (username/password + OIDC)

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/auth/providers` | Password + SSO providers; `setupAvailable` |
| `POST` | `/auth/setup` | Create the first admin (only when zero users) |
| `POST` | `/auth/login` | `{ username, password }` → `{ token, user }` |
| `POST` | `/auth/logout` | Revoke the current session |
| `GET` | `/auth/me` | Current user + project memberships |
| `GET` | `/auth/oidc/start` | Redirect to GitHub / Authelia / Keycloak / OIDC |
| `GET` | `/auth/oidc/callback` | Code exchange → redirect to `/login?token=…` |
| `GET/POST` | `/users` | List / create users (instance admin) |
| `PATCH/DELETE` | `/users/:id` | Update / delete (instance admin) |
| `GET/POST` | `/projects/:slug/members` | List / add members (viewer / owner) |
| `PATCH/DELETE` | `/projects/:slug/members/:userId` | Change role / remove (owner) |

Project roles: `owner` > `editor` > `viewer`. Instance role `admin` bypasses
project membership. Creating a project makes the caller its `owner`. Overview and
project lists only include projects the caller can see.

OIDC env: `OIDC_PROVIDER` (`github` \| `authelia` \| `keycloak` \| `oidc`),
`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`
(or `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`). Bootstrap:
`BOOTSTRAP_ADMIN_USER` + `BOOTSTRAP_ADMIN_PASSWORD`.

Discover mode via `authRequired` / `multiUser` / `setupAvailable` on `GET /meta`.

## Errors

Every failure has the same envelope:

```json
{
  "error": {
    "code": "validation_failed",
    "message": "request body failed validation",
    "details": [
      { "field": "status", "message": "must be one of: todo, in_progress, blocked, done, cancelled" },
      { "field": "due", "message": "is not a real calendar date" }
    ]
  }
}
```

`code` is stable — branch on it. `message` is for humans. `details` appears on
`422` and lists **every** invalid field, not just the first.

| Status | Code | Meaning |
|---|---|---|
| 400 | `invalid_json` | Body is not parseable JSON. |
| 400 | `invalid_body` | Body parsed but is not a JSON object. |
| 400 | `invalid_slug` | Slug in the path is malformed. |
| 400 | `invalid_id` | Id in the path is malformed. |
| 400 | `invalid_format` | Unknown `format` on export. |
| 400 | `clone_source_missing` | `cloneFrom` names a project that does not exist. |
| 401 | `unauthorized` | Auth on, credential absent. |
| 403 | `forbidden` | Auth on, token wrong. |
| 404 | `not_found` | No such project, item or endpoint. |
| 404 | `unversioned_api_removed` | You called the old `/api/*` surface. |
| 405 | `method_not_allowed` | Response carries an `Allow` header. |
| 409 | `still_referenced` | Workstream/milestone still used by tasks. |
| 412 | `precondition_failed` | `If-Match` did not match. |
| 413 | `payload_too_large` | Body over `MAX_BODY_BYTES`. |
| 422 | `validation_failed` | See `details`. |
| 500 | `project_data_corrupt` | The project's JSON file is unparseable. |
| 500 | `project_data_missing` | Registry lists it, data file unreadable. |
| 500 | `registry_corrupt` | `registry.json` is unparseable. |
| 500 | `internal_error` | Unexpected fault; details are logged, not returned. |

## Concurrency and ETags

Concurrent mutations cannot lose each other: each one re-reads the project
document inside a per-project lock. Twenty parallel task creations produce twenty
tasks with twenty distinct ids.

That protects against *interleaving*, not against *stale overwrites* — two clients
that both read a task and both PATCH it still resolve last-write-wins. To detect
that, use the ETag:

1. Read anything that returns an `ETag` (state, a collection, an item). It is the
   version of the whole project document.
2. Send it back as `If-Match` on your mutation.
3. If the project changed in between you get `412 precondition_failed`. Re-read
   and retry.

`If-Match: *` always matches. Omitting the header opts out.

Because the ETag covers the whole document, an unrelated change elsewhere in the
same project also invalidates it. That is intentional — the document is the unit
of atomicity — but it means `If-Match` is best for read-modify-write cycles, not
for high-frequency independent edits.

## Endpoints

### Service

| Method | Path | Notes |
|---|---|---|
| `GET` | `/healthz` | Liveness. Open even when auth is on. Reads no project data. |
| `GET` | `/openapi.yaml` | This API's spec. |
| `GET` | `/api/v1/meta` | Version, enum values, `authRequired`, limits. |
| `GET` | `/api/v1/overview` | Cross-project rollup for a dashboard. See below. |
| `GET/PATCH` | `/api/v1/settings` | Appearance: accent colour and classification banner. |
| `GET/POST` | `/api/v1/people` | The assignee roster / register someone. |
| `DELETE` | `/api/v1/people/{name}` | Remove someone. `409` while still assigned, unless `?force=true`. |
| `GET/POST` | `/api/v1/tags` | The global tag vocabulary / register a global tag. |
| `PATCH` | `/api/v1/tags/{name}` | Rename (cascades everywhere), merge, demote to one project, or set description. |
| `DELETE` | `/api/v1/tags/{name}` | Remove a global tag. `409` while in use; `?force=true` untags first. |

### Overview

`GET /api/v1/overview?horizonDays=7&limit=10`

Everything a dashboard needs in one request, so it does not have to fetch each
project and redo the date arithmetic:

- `today` — the server-local date every comparison is made against.
- `totals` — projects, tasks, done, `open`, blocked, overdue, dueSoon, openRisks.
- `projects[]` — each `ProjectSummary` plus `open`, `blocked`, `overdue`,
  `dueSoon` and a `byStatus` histogram. Newest-updated first.
- `attention` — four lists (`overdue`, `dueSoon`, `blocked`, `risks`), each
  `{ total, items }`. `total` is the real count even when `items` is capped by
  `limit`, so a UI can honestly say "and 12 more".

"Open" means `todo`, `in_progress` or `blocked`. **Done and cancelled tasks are
never overdue**, whatever their due date. Overdue and due-soon lists are sorted
soonest-first; risks are sorted highest-impact-first. Every attention item
carries `slug`, `project` and `id` so it can link back without another call.

If one project's file is unreadable it is returned with `unreadable: true` and
zeroed counts rather than failing the whole response.

### Projects

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/v1/projects` | `{ projects: [...] }` with rollup stats. `?archived=true\|false` filters; omit for all. |
| `POST` | `/api/v1/projects` | Body `{ name, color?, cloneFrom? }` → `201` + `Location`. |
| `GET` | `/api/v1/projects/{slug}` | Registry entry + stats. |
| `PATCH` | `/api/v1/projects/{slug}` | `{ name?, color?, archived? }`. Renaming also updates `meta.title`. |
| `DELETE` | `/api/v1/projects/{slug}` | `204`. Removes the data file and the exports. |
| `GET` | `/api/v1/projects/{slug}/state` | The entire project document. Carries `ETag`. |
| `GET/POST` | `/api/v1/projects/{slug}/tags` | The vocabulary this project may use / register a project-scoped tag. |
| `PATCH` | `/api/v1/projects/{slug}/tags/{name}` | Rename, merge, promote to global, or set description. |
| `DELETE` | `/api/v1/projects/{slug}/tags/{name}` | Remove a project tag. `409` while in use; `?force=true` untags first. |
| `GET` | `/api/v1/projects/{slug}/export` | `?format=markdown\|tasks.csv\|risks.csv`. Returns text. |

`cloneFrom` copies workstreams and milestones from an existing project, not its
tasks or risks. It must be a valid slug that exists.

Project stats on list/get: `total` (tasks), `done`, `openRisks` (not closed),
`updatedAt`.

### Tasks, risks, workstreams, milestones

All four follow the same shape, where `<coll>` is `tasks`, `risks`,
`workstreams` or `milestones`:

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/v1/projects/{slug}/<coll>` | `{ <coll>: [...], total, offset, limit }` + `ETag`. |
| `POST` | `/api/v1/projects/{slug}/<coll>` | `201` + `Location`. |
| `GET` | `/api/v1/projects/{slug}/<coll>/{id}` | Single item + `ETag`. |
| `PATCH` | `/api/v1/projects/{slug}/<coll>/{id}` | Partial update; only supplied fields change. |
| `DELETE` | `/api/v1/projects/{slug}/<coll>/{id}` | `204`. |

There is no `PUT` — it returns `405` with an `Allow` header. `PATCH` is always
partial.

**Task list filters** (all AND-combined):

| Param | Behaviour |
|---|---|
| `status` | Exact. |
| `priority` | Exact. |
| `workstream` | Exact id. |
| `milestone` | Exact id. |
| `owner` | Case-insensitive exact. |
| `tag` | Case-insensitive; matches if the task carries the tag. |
| `q` | Case-insensitive substring over `title` and `notes`. |
| `limit` | Omit for unlimited. Capped at 1000. |
| `offset` | Default 0. |

`total` is the count **after** filtering and **before** pagination.

**Deleting a workstream or milestone** that tasks still reference fails with
`409 still_referenced`, listing the offending task ids — add **`?force=true`**
to clear the reference from those tasks and delete anyway. The same flag applies
to `DELETE /people/{name}`, which unassigns the person first (a co-assignee on
the same task survives), and to tag deletion. In every case the guard is the
default so a script cannot cascade by accident, forced deletes return `200` with
a report instead of `204`, and **the tasks themselves are never deleted**.

**Completing a workstream or milestone.**
`POST /api/v1/projects/{slug}/{workstreams|milestones}/{id}/complete` sets its
`status` to `complete`. Pass `{ "closeTasks": true }` to also move its still-open
tasks to `done`. Cancelled tasks are left alone — cancelled is a decision, not
an omission. The response reports `closed` and `stillOpen`, so completing a
container over unfinished work is visible rather than silent. `status: "active"`
reopens it.

## Object shapes

### Assignees

`owner` is a **closed roster**, not free text, and it is routinely plural — a
task can be owned by several people or orgs at once.

The stored value is still a plain **string**, so exports, CSV and existing
clients are unaffected. It is simply always the canonical sorted join of
registered names: submit `SOSi + Austen` and it is stored as `Austen + SOSi`.
That canonicalisation is the point — free text had the same pair stored two
ways.

An unregistered name is a `422` that lists who is known. Register with
`POST /api/v1/people`; removal is refused while anyone is still assigned,
unless you pass `?force=true`.

## Appearance settings

`GET /api/v1/settings` returns appearance for the caller, and `PATCH` changes
it. **Classification** is instance-wide (admins only once multi-user auth is
on): if this instance is marked CUI, it is marked CUI on every screen.
**Accent** is per signed-in user in multi-user mode (`scope: "user"`); without
multi-user it stays on the shared settings document (`scope: "instance"`).

```json
{
  "settings": { "accent": "#2f6feb",
                "classification": { "enabled": false, "level": "unclassified", "caveat": "" } },
  "resolved": { "accent": "#2f6feb",
                "classification": { "id": "unclassified", "label": "UNCLASSIFIED",
                                    "color": "#008000", "text": "#ffffff",
                                    "caveat": "", "banner": "UNCLASSIFIED" } },
  "levels":   [ /* the five below, in ascending order */ ],
  "defaults": { /* what a reset restores */ },
  "scope":    "user"
}
```

`settings.accent` is the effective accent for the caller; classification in
`settings` is what is stored instance-wide. `resolved` is what to render,
including the assembled `banner` string and the foreground colour to put on
that background. A `PATCH` merges — send only what changes — and returns the
same shape.

**`accent`** is a hex colour (default `#2f6feb`). `""` resets it to the
default, which is otherwise impossible to get back without knowing the
original by heart. Only the base hue is stored; the hover and "soft" relatives
are mixed from it in CSS, per theme, so a custom accent tracks light/dark
automatically.

**Classification levels** are a closed set. There is no universally mandated hex
value for a marking, so these are the colours in common use — a convention, not
an authority. That is also why the banner always renders the written label and
why a free-text level is not offered: a marking nobody else recognises is not a
marking.

| `level` | Banner | Colour |
| --- | --- | --- |
| `unclassified` | UNCLASSIFIED | `#008000` |
| `cui` | CUI | `#6f2c91` |
| `confidential` | CONFIDENTIAL | `#005ea8` |
| `secret` | SECRET | `#c8102e` |
| `top-secret` | TOP SECRET | `#ff8c00` |

`caveat` is appended after `//` — `{"level":"secret","caveat":"noforn"}` renders
`SECRET//NOFORN`. It is upper-cased and restricted to marking syntax (letters,
digits, and `/ , ( ) . _ -`), so it cannot carry newlines or markup into the
banner. `""` clears it.

`text` is shipped per level rather than derived in CSS because the answer is not
uniform: white fails badly on the TOP SECRET orange (2.3:1) where black clears
9:1, while every other level needs white. A test asserts every pair stays above
4.5:1.

**The banner is a visual aid, not access control.** It is rendered by the
browser from settings the API hands out to anyone who can reach it. It tells a
reader how to treat what is on screen; it does not stop anyone reaching it. On a
brand-new browser with nothing cached there is a brief unmarked frame before the
first fetch resolves, for the same reason.
On first run the roster is seeded from the owners already in use, splitting
compound values so it holds people rather than pairs.

Workstream `owner` is deliberately still free text — it is a note about who
leads an area, not an assignment.

### Tags

Tags are a **closed vocabulary**. A task may carry at most **4**, and each must
already be registered in one of two scopes:

| Scope | Lives in | Available to |
|---|---|---|
| `global` | `data/tags.json` | Every project. |
| `project` | The project document | That project only. |

The set a task may draw on is the union of the two. Names match
case-insensitively, so `Airgap` and `airgap` are one tag.

Using an unregistered tag is a `422` that names the closest existing tag:

```json
{ "error": { "code": "validation_failed", "details": [
  { "field": "tags", "message": "unknown tag \"tenancyy\"; did you mean \"tenancy\"? — register it first via POST /api/v1/tags (global) or POST /api/v1/projects/<slug>/tags (this project)" }
] } }
```

That is the point: free text is what produced 44 distinct tags across 67 tasks
with 18 used exactly once. Creating a tag is now a deliberate act.

`GET /api/v1/projects/{slug}/tags` returns the whole available vocabulary with
per-tag `uses`, plus `unused` and `singletons` lists so the sprawl is visible.
The bundled UI exposes all of this at **`/admin`** — both scopes on one page,
since promote/demote moves a tag between them.

Deleting a tag is refused with `409 still_referenced` while any task carries it.
That is the default so a script or an agent cannot strip a tag off eighteen
tasks as a side effect of tidying. Add **`?force=true`** to do it deliberately:
the tag is removed from every task carrying it and then deleted, and the
response is `200` with `{ deleted, untagged, … }` instead of a bare `204`. The
tasks themselves are never deleted.

Renaming also cascades, and is the right move when the tag should survive under
a different name:

| Body | Effect |
|---|---|
| `{ "name": "newname" }` | Rename. Every task carrying the old name is retagged. |
| `{ "name": "existing" }` | **Merge.** Tasks carrying both end up with one; the old entry is removed. Merging can only reduce a task's tag count, so the 4-tag cap is never breached. |
| `{ "scope": "global" }` on a project tag | **Promote.** Now usable by every project; tasks are untouched. Redundant same-named copies in other projects are removed, so one tag has one definition. |
| `{ "scope": "project", "slug": "x" }` on a global tag | **Demote** into project `x`. Refused with `409` if tasks outside `x` still use it, naming them. |
| `{ "description": "..." }` | Set the description. |

A global rename reaches every project's tasks — otherwise they would be left
carrying a tag no vocabulary contains, and their next save would fail.

Tag names may contain colons, so a vocabulary can be **namespaced** —
`si:sosi`, `isv:poolside`, `env:airgap`. The filter understands that:

| `?tag=` | Matches |
|---|---|
| `si:sosi` | exactly that tag |
| `isv:*` | every tag in the `isv` namespace |
| `*:*` | every namespaced tag |
| `isv` | exactly `isv` — a bare prefix is **not** a partial match |

Each tag in a list response carries its `namespace` (the part before the first
colon, or `null`), and the project endpoint returns the set of `namespaces` in
use. That is derived server-side so the convention has one definition — an agent
reading the API groups the same way the UI draws.

**The vocabulary is data, not app design.** It lives in `data/tags.json` (global)
and in each project document (project-scoped). A fresh deployment gets a small
**starter set** of workflow tags — `built`, `blocked-external`, `decision`,
`reference` and so on — written once when `data/tags.json` does not exist.
Delete any of them and define your own; nothing about the taxonomy is compiled
in. The same is true of the assignee roster in `data/people.json`.

**Existing data was not invalidated** when the closed vocabulary landed: each
project's list was seeded from the tags its tasks already used.

### Task

```json
{
  "id": "T12",
  "title": "Ship the thing",
  "workstream": "WS1",
  "milestone": "M2",
  "owner": "Austen",
  "due": "2026-08-01",
  "priority": "high",
  "status": "in_progress",
  "notes": "**Markdown** description.",
  "tags": ["airgap", "critical"],
  "subtasks": [{ "id": "ST7", "text": "step 1", "notes": "optional detail", "done": true }]
}
```

| Field | Rules |
|---|---|
| `title` | Required on create. Non-empty, ≤ 500 chars. |
| `status` | `todo`, `in_progress`, `blocked`, `done`, `cancelled`. Default `todo`. |
| `priority` | `low`, `medium`, `high`. Default `medium`. |
| `owner` | A **registered assignee**, or several joined with ` + `. Must exist in the roster (`GET /api/v1/people`); `""` means unassigned, which is the default. Matched case-insensitively and stored in a **canonical sorted order**, so `"SOSi + Austen"` and `"Austen + SOSi"` are one value. |
| `due` | `YYYY-MM-DD` or `""`. Rejects impossible dates like `2026-02-30`. |
| `workstream` / `milestone` | Must be an id that exists **in this project**, or `""`. |
| `notes` | Markdown, ≤ 20000 chars. |
| `tags` | **At most 4**, and every one must already exist in the project's vocabulary. Array of strings or a comma-separated string. De-duplicated and matched case-insensitively; the first occurrence's casing is kept. |
| `subtasks` | ≤ 500 entries. Each has a one-line `text` title (≤ 500 chars; whitespace runs are collapsed on write) and optional `notes` detail (≤ 2000 chars, omitted when empty). Ids are assigned server-side. |
| `cancelledReason` | **Required** when `status` is `cancelled`. Removed automatically when the task leaves `cancelled`. |

### Risk

```json
{ "id": "R3", "risk": "Show-floor network unreliable", "impact": "high", "status": "open", "mitigation": "Airgap-first design." }
```

`risk` required on create. `impact` one of `low`/`medium`/`high` (default
`medium`). `status` one of `open`/`mitigating`/`closed` (default `open`).
Unknown fields are dropped.

### Workstream / Milestone

```json
{ "id": "WS4", "name": "Platform", "owner": "Austen", "purpose": "base layer" }
{ "id": "M2",  "name": "Alpha", "target": "2026-08-01", "exit": "demo works" }
```

`name` required on create. `target` is `YYYY-MM-DD` or `""`.

## Configuration

| Var | Default | Notes |
|---|---|---|
| `PORT` | `4173` | |
| `HOST` | `0.0.0.0` | |
| `API_TOKEN` | *(unset)* | Set to require `Authorization: Bearer`. |
| `CORS_ORIGIN` | *(unset)* | Set to enable CORS for that origin and answer preflights. |
| `MAX_BODY_BYTES` | `1048576` | Request body ceiling. |
| `LOG_REQUESTS` | `1` | `0` silences the per-request log line. |
| `DATA_DIR` | `./data` | Durable state. |
| `EXPORTS_DIR` | `./exports` | Derived; safe to delete. |

## Recipes

Create a task and read it back:

```sh
BASE=http://localhost:4173/api/v1
curl -sS -X POST "$BASE/projects/my-project/tasks" \
  -H 'Content-Type: application/json' \
  -d '{"title":"Write the runbook","priority":"high","workstream":"WS1"}'
```

Safe read-modify-write with `If-Match`:

```sh
ETAG=$(curl -sS -D- -o /dev/null "$BASE/projects/my-project/state" \
       | awk 'tolower($1)=="etag:"{print $2}' | tr -d '\r')

curl -sS -X PATCH "$BASE/projects/my-project/tasks/T1" \
  -H 'Content-Type: application/json' -H "If-Match: $ETAG" \
  -d '{"status":"done"}'
# 412 => someone else changed the project; re-read and retry.
```

Everything still open, by priority:

```sh
curl -sS "$BASE/projects/my-project/tasks?status=todo&priority=high"
```

With auth on:

```sh
curl -sS -H "Authorization: Bearer $API_TOKEN" "$BASE/projects"
```

## Migrating from the unversioned API

The old `/api/*` surface is gone; it now returns `404 unversioned_api_removed`.
Changes that affect callers:

| Before | Now |
|---|---|
| `/api/projects/...` | `/api/v1/projects/...` |
| `GET /projects` → bare array | `{ "projects": [...] }` |
| `GET .../tasks` → bare array | `{ "tasks": [...], "total", "offset", "limit" }` |
| `GET .../tags` → bare array | `{ "tags": [...] }` |
| `DELETE` → `200` + deleted object | `204` with no body |
| `{ "error": "some string" }` | `{ "error": { "code", "message", "details"? } }` |
| Validation failure → `400` | `422` with per-field `details` |
| `PUT` accepted as an alias for `PATCH` | `405` with `Allow` |
| Any thrown error → `400` | Correct status; genuine faults are `500` |

New in v1: `meta`, `healthz`, `export`, workstream and milestone write endpoints,
task filtering/search/pagination, ETag/`If-Match`, bearer auth, CORS.

Behaviour changes worth knowing:

- A task's `workstream`/`milestone` must now reference something real. Previously
  any string was accepted, which produced dangling references in exports.
- Deleting a referenced workstream/milestone is refused (`409`) instead of
  silently orphaning tasks.
- Risk `PATCH` is validated. Previously the request body was merged in wholesale,
  so any field name and any value persisted.
- Ids are no longer recycled after a delete.
