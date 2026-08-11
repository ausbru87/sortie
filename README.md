# Sorties

A zero-dependency, single-binary-feel Node.js work tracker for sorties (projects)
and objectives (tasks). Runs on any host with Node 22.5+. No `npm install`, no
external services. Sortie documents stay as portable JSON; multi-user auth and
ACLs use SQLite (`data/tracker.db`).

This repository (`ausbru87/sortie`) is the single source for the product. Agent
contributors: see **[AGENTS.md](AGENTS.md)**.

**UI vocabulary** (API and stored JSON still use the older names in parentheses):

| UI | API / storage |
|---|---|
| Sortie | project |
| Objective | task |
| Check | subtask |
| Track | workstream |
| Waypoint | milestone |
| Hazard | risk |
| Ready Room | personal backlog (per-user; not a shared sortie) |

- A dashboard at `/` showing every sortie plus what needs attention now:
  overdue, due soon, blocked, and open hazards across all of them.
- Multiple sorties, each with objectives / tracks / waypoints / hazards.
- **Ready Room** — a per-user personal backlog from the account menu (not shared).
- Kanban board and list views, drag-and-drop, click-to-edit.
- Markdown descriptions, checks (subtasks), filters, search.
- **Tags are a closed vocabulary** — global or sortie-scoped, max 4 per objective —
  so a typo can no longer mint a new tag.
- **Assignees** are the union of login users (by display name) and a manually
  registered people roster; values may be plural and are canonicalised on write.
- Dark and light themes (near-black ink + **blue** accent `#2f6feb`, Geist /
  JetBrains Mono). Multi-user accounts can override accent under Appearance.
- Objective states: `todo`, `in_progress`, `blocked`, `done`, `cancelled`
  (cancellation requires a reason).
- Data persisted to plain JSON files; human-readable Markdown / CSV exports
  regenerated on every save.
- Documented, versioned HTTP API at `/api/v1` — see **[docs/api.md](docs/api.md)**
  and **[openapi.yaml](openapi.yaml)**.
- Optional auth: shared `API_TOKEN`, per-user username/password, or OIDC
  (Keycloak, Authelia, GitHub). Prefer naming the configured provider in the UI
  over a generic “SSO” label. Sortie-level roles: owner / editor / viewer.
- ETag/`If-Match` optimistic concurrency.
- An **[MCP server](mcp/)** so agents can drive Sorties over HTTP.
- Installable as a **PWA** — works on an iPhone home screen, offline-tolerant.

We are prototyping: local Docker on aquarius is the sandbox. Prefer visible
iteration over polish-first process until homelab + GovCloud go live for real.

## Run it

```sh
node server.js
# or, on a different port / interface:
PORT=8080 HOST=0.0.0.0 node server.js
```

Then open <http://localhost:4173>. `/` is the dashboard, a sortie lives at
`/p/<slug>`, and `/admin` manages the tag vocabulary, assignee roster, users,
and memberships. The glyph in the top-left goes back to the dashboard.

That is the entire install. Node's standard library is the only dependency.

### Docker multi-user sandbox

For ACL / team testing on Compose (demo admin + seed members, optional PubSec
sales fixture), see **[docker/README.md](docker/README.md)**. Short path:

```sh
cp docker/.env.example docker/.env
docker compose -f docker/docker-compose.yml --env-file docker/.env up -d --build
./docker/seed-demo-users.sh          # user1–user3 / password
# optional fuller sales sandbox:
./docker/seed-pubsec-sales.sh        # morgan/avery/jordan/casey / password
```

Open `/login` (demo admin is `admin` / `admin` when using the example env).

## Data layout

```
data/
  tracker.db                      # users, sessions, OIDC links, sortie memberships
  registry.json                   # list of sorties (slug, name, color, archived)
  projects/
    <slug>.json                   # per-sortie state (tasks/workstreams/milestones/risks)
exports/
  <slug>/
    TRACKER.md                    # regenerated on every save
    tasks.csv
    risks.csv
public/                           # static UI (index.html, app.js, styles.css, brand assets)
server.js                         # HTTP server + API
openapi.yaml                      # API spec; also served at GET /openapi.yaml
docs/api.md                       # API reference
test/                             # API test suite (node --test)
mcp/                              # MCP server for agents (the only npm deps)
docker/                           # Compose image + local auth seeding
helm/sortie/                      # Kubernetes (incl. GovCloud EKS)
```

`data/` is the durable state. `exports/` is derived and safe to delete; it will be
rewritten on the next save. Both directories are created on first run.

### Persistence and reset

- Copy `data/` to migrate the app to a new host. Everything is portable JSON
  plus `tracker.db`.
- Delete `data/registry.json` (and optionally `data/projects/*.json`) to start
  fresh. The next launch will create an empty registry.
- The server also auto-migrates a legacy single-project `data/project.json` into
  the multi-project layout on first launch, if that file exists.

## API surface

Everything lives under **`/api/v1`**. Paths and JSON field names keep
`project` / `task` / `subtask` / `workstream` / `milestone` / `risk` for
compatibility. The full reference is **[docs/api.md](docs/api.md)**; the
machine-readable spec is **[openapi.yaml](openapi.yaml)**, which a running
instance also serves at `GET /openapi.yaml`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/healthz` | Liveness. Open even when auth is on; reads no project data. |
| `GET` | `/api/v1/meta` | Version, enum values, `authRequired`, limits. |
| `GET` | `/api/v1/overview` | Cross-project rollup: totals, per-project counts, what needs attention. |
| `GET/POST` | `/api/v1/tags` | Global tag vocabulary / register one. |
| `GET/PATCH` | `/api/v1/settings` | Accent colour and classification banner (accent is per-user when multi-user is on). |
| `GET/POST` | `/api/v1/people` | Manual assignee roster / register someone (login users are also assignable). |
| `GET/POST` | `/api/v1/projects` | List (with stats) / create. |
| `GET/PATCH/DELETE` | `/api/v1/projects/:slug` | Registry entry; rename/recolour/archive; delete. |
| `GET` | `/api/v1/projects/:slug/state` | The whole project document, with an `ETag`. |
| `GET/POST` | `/api/v1/projects/:slug/<coll>` | List (filter, search, paginate) / create. |
| `GET/PATCH/DELETE` | `/api/v1/projects/:slug/<coll>/:id` | Read / partial update / delete. |
| `GET` | `/api/v1/projects/:slug/tags` | Distinct tags across the project. |
| `GET` | `/api/v1/projects/:slug/export` | `?format=markdown\|tasks.csv\|risks.csv`. |

`<coll>` is `tasks`, `risks`, `workstreams` or `milestones` — all four have the
same CRUD shape. There is no `PUT`; `PATCH` is always partial.

Errors are always `{ "error": { "code", "message", "details"? } }`, where `code`
is stable and `details` lists every invalid field on a `422`.

> **Upgrading:** the earlier unversioned `/api/*` surface has been removed and now
> returns `404 unversioned_api_removed`. Collections are wrapped in an envelope
> (`{ "projects": [...] }` rather than a bare array) and `DELETE` returns `204`.
> See [the migration table](docs/api.md#migrating-from-the-unversioned-api).

### Task (objective) shape

```json
{
  "id": "T1",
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

A subtask (check) is a one-line `text` title (whitespace runs are collapsed on
write, so it stays one line) plus optional `notes` detail. In the UI a check
shows as a single line whatever its length; click it to expand and edit the
title and the description.

Cancelled tasks additionally carry `cancelledReason` (required by the API; the UI
prompts for it). The field is cleared automatically when a cancelled task moves
back to an active status.

### Workstreams and milestones (tracks / waypoints)

They use short ids (`WS1`, `M2`, ...) that tasks reference. Three ways to manage
them:

- **The API.** Full CRUD at `/api/v1/projects/:slug/workstreams` and
  `.../milestones`. This is the way; the UI does not yet edit them as full
  collections everywhere.
- **Clone at project creation.** Pass `cloneFrom: "<slug>"` to inherit another
  project's workstream and milestone structure (with empty tasks / risks).
- **Edit the JSON.** Stop the server, edit `data/projects/<slug>.json`, restart.
  Still supported — the server tolerates a hand-edited document with whole
  collections missing.

A task may only reference a workstream or milestone that exists in the same
project, and deleting one that tasks still point at is refused with
`409 still_referenced`. That keeps the exports free of dangling references.

## Agents (MCP)

[`mcp/`](mcp/) is an MCP server that exposes the API as tools, so an agent can
read and edit projects, tasks, risks, workstreams and milestones. It talks to
Sorties over HTTP and holds no data of its own. Env vars still use the
`TRACKER_*` names for compatibility.

```sh
cd mcp && npm install
TRACKER_URL=http://localhost:4173 node index.js    # stdio transport
```

See [mcp/README.md](mcp/README.md) for client configuration. This is the only part
of the repo with dependencies — the Sorties server itself stays zero-dependency.

## Install it on a phone

The app is a PWA. On iOS open it in **Safari** (Chrome on iOS cannot install
web apps), then Share → **Add to Home Screen**. It launches without browser
chrome, keeps its own icon, and tolerates being offline.

Two things are required and easy to get wrong:

- **HTTPS.** Service workers only register over TLS (or on `localhost`), so a
  bare `http://<ip>:4173` will install the icon but not the offline behaviour.
- **Correct content types.** The manifest must be served as
  `application/manifest+json` and the icons as `image/png`, or the browser
  quietly declines to install with nothing shown in the UI. `server.js` sets
  both; the test suite pins them.

Caching is **network-first** for everything same-origin and **never** applied to
`/api/**`. Fresh whenever the phone can reach the server, still opens offline
from cache, and a deploy can't strand a phone on an old build. Offline you get
the last-loaded shell and an honest error from the API rather than stale project
data presented as current.

Icons are generated from the same geometry as the favicon by
[`tools/make-icons.py`](tools/make-icons.py) (stdlib only, no image library):

```sh
python3 tools/make-icons.py
```

Regenerate after changing the glyph or `--accent`.

## Tests

```sh
npm test            # API + auth suites  (node --test, no dependencies)
cd mcp && npm test  # MCP suite  (needs npm install first)
```

The API suite spawns real server processes against scratch directories under
`os.tmpdir()`, so it never touches your `data/`. The MCP suite additionally drives
a real stdio session — nothing is mocked. PubSec sales fixture coverage:
`node --test test/pubsec-sales.test.js`.

## Multi-user auth

Open by default (same as before). To turn on accounts:

```sh
# Option A — create the first admin via the UI at /login, or:
curl -X POST http://localhost:4173/api/v1/auth/setup \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"choose-a-long-password"}'

# Option B — bootstrap on boot:
BOOTSTRAP_ADMIN_USER=admin BOOTSTRAP_ADMIN_PASSWORD=choose-a-long-password node server.js

# Option C — OIDC (Keycloak example; Authelia is the same pattern):
OIDC_PROVIDER=keycloak \
OIDC_ISSUER=https://sso.example/realms/main \
OIDC_CLIENT_ID=sortie \
OIDC_CLIENT_SECRET=… \
OIDC_REDIRECT_URI=https://sortie.example/api/v1/auth/oidc/callback \
node server.js
```

GitHub App / OAuth App: set `OIDC_PROVIDER=github` (or `GITHUB_CLIENT_ID` /
`GITHUB_CLIENT_SECRET`) and `OIDC_REDIRECT_URI`. Authelia uses standard OIDC
discovery from `OIDC_ISSUER`.

Sortie access is membership-based (`owner` / `editor` / `viewer`). Instance
admins manage users and global tags/people/settings. Classification banner is
instance-wide; accent is per signed-in user when multi-user is on. Login users
are automatically selectable as assignees by display name. The legacy
`API_TOKEN` still works as a service admin for MCP.

## Deployment

This repository is the single source for Sorties. The app is a long-lived
Node 22.5+ process: JSON project docs and SQLite auth/ACL state (`tracker.db`)
both live under `DATA_DIR`. Docker and Kubernetes use the bundled
filesystem/SQLite adapters; optional persistent adapters can be injected
without forking application code. See
[`docs/deployment-adapters.md`](docs/deployment-adapters.md).

Full notes live in **[deploy/README.md](deploy/README.md)**.
AWS GovCloud EKS migration runbooks are in **[docs/govcloud/](docs/govcloud/)**.

| Runtime | Entry point |
|---|---|
| Bare process / systemd | `node server.js` (unit below) |
| Docker / Compose | [`docker/`](docker/) |
| Kubernetes (incl. GovCloud EKS) | [`helm/sortie/`](helm/sortie/) |
| Container platforms (Cloud Run, ECS Fargate, …) | [`deploy/serverless/`](deploy/serverless/) |

**Do not run more than one replica against the same data volume.** Project write
locks are in-process, and SQLite expects a single writer. Native FaaS (Lambda
et al.) needs a storage rewrite — use a container platform with a volume instead.
Do not add Vercel or Neon dependencies.

```sh
docker compose -f docker/docker-compose.yml --env-file docker/.env up -d --build
# or build once and reuse everywhere:
docker build -f docker/Dockerfile -t sortie:local .
```

Mount `/app/data` (or set `DATA_DIR`) so state survives restarts. `exports/` is
derived and does not need a volume. Probes should hit `GET /healthz` — open even
when auth is on, and it reads no project data.

### systemd

Still fine on any small VM with Node 22.5+:

```ini
# /etc/systemd/system/sortie.service
[Unit]
Description=Sorties
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/sortie
ExecStart=/usr/bin/node server.js
Environment=PORT=4173
Environment=HOST=0.0.0.0
Restart=on-failure
User=sortie
Group=sortie

[Install]
WantedBy=multi-user.target
```

If you want TLS or a public hostname, front it with `nginx`, `caddy`,
`traefik`, or a Kubernetes Ingress and terminate TLS there. The app itself is
plain HTTP. OIDC redirect URIs should use that public HTTPS origin.

## Environment variables

| Var | Default | Notes |
|---|---|---|
| `PORT` | `4173` | Listening port. |
| `HOST` | `0.0.0.0` | Listening interface. |
| `API_TOKEN` | *(unset)* | Shared bearer; acts as instance admin when multi-user is on. |
| `AUTH_REQUIRED` | *(unset)* | `1` forces auth even before any user exists (setup/OIDC still public). |
| `BOOTSTRAP_ADMIN_USER` / `BOOTSTRAP_ADMIN_PASSWORD` | *(unset)* | Create the first admin on boot when the user table is empty. |
| `OIDC_PROVIDER` | *(unset)* | `github`, `authelia`, `keycloak`, or `oidc`. |
| `OIDC_ISSUER` | *(unset)* | Issuer URL for Authelia / Keycloak / generic OIDC. |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | *(unset)* | OIDC client credentials. |
| `OIDC_REDIRECT_URI` | *(unset)* | Must match the IdP app config (`…/api/v1/auth/oidc/callback`). |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | *(unset)* | Aliases for GitHub OAuth. |
| `CORS_ORIGIN` | *(unset)* | Set to enable CORS for that one origin and answer preflights. |
| `MAX_BODY_BYTES` | `1048576` | Request body ceiling; over it returns `413`. |
| `LOG_REQUESTS` | `1` | `0` silences the per-request log line (`/healthz` is never logged). |
| `DATA_DIR` | `./data` | Durable state (JSON projects + `tracker.db`). |
| `EXPORTS_DIR` | `./exports` | Derived output. Override mainly for tests. |
| `SESSION_TTL_MS` | `14d` | User session lifetime in milliseconds. |
| `SORTIE_DOCUMENT_STORE` | *(unset)* | Optional module path for the document-store adapter. |
| `SORTIE_IDENTITY_STORE` | *(unset)* | Optional module path for the identity-store adapter. |

## Backing up

`data/` is the source of truth. `tar czf backup.tgz data/` is a complete backup.
Restoring is `tar xzf backup.tgz` next to `server.js`. No migrations to run.

## License

Sorties is open source under the **[MIT License](LICENSE)** — free to use,
modify, and distribute, with copyright and warranty disclaimer retained.

## Notes

- Fonts (Geist / JetBrains Mono) are loaded from Google Fonts. The app degrades to
  system sans-serif if that CDN is unreachable. Nothing else calls the internet.
- Default brand accent is blue (`#2f6feb`). To re-skin globally, change `--accent`
  (and its `-hover`/`-soft` relatives) in `public/styles.css`, or let users set
  a personal accent under Appearance when multi-user auth is on. The header
  glyph is three descending bars in `public/index.html` /
  `public/brand/logos/favicon.svg`.
- Static assets are served with `Cache-Control: no-cache` so edits during
  development show up immediately without a hard reload.
