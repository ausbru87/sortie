# Project Tracker

A zero-dependency, single-binary-feel Node.js project tracker. Runs on any host with
Node 18+. No `npm install`, no database, no external services.

- Multiple projects, each with its own tasks / workstreams / milestones / risks.
- Kanban board and list views, drag-and-drop, click-to-edit.
- Markdown descriptions, subtasks, tags, filters, search.
- Dark and light themes (Coder brand palette + Geist typeface).
- Task states: `todo`, `in_progress`, `blocked`, `done`, `cancelled` (cancellation
  requires a reason).
- Data persisted to plain JSON files; human-readable Markdown / CSV exports
  regenerated on every save.

## Run it

```sh
node server.js
# or, on a different port / interface:
PORT=8080 HOST=0.0.0.0 node server.js
```

Then open <http://localhost:4173>.

That is the entire install. Node's standard library is the only dependency.

## Data layout

```
data/
  registry.json                   # list of projects (slug, name, color, archived)
  projects/
    <slug>.json                   # per-project state (tasks/workstreams/milestones/risks)
exports/
  <slug>/
    TRACKER.md                    # regenerated on every save
    tasks.csv
    risks.csv
public/                           # static UI (index.html, app.js, styles.css, brand assets)
server.js                         # HTTP server + API
```

`data/` is the durable state. `exports/` is derived and safe to delete; it will be
rewritten on the next save. Both directories are created on first run.

### Persistence and reset

- Copy `data/` to migrate the app to a new host. Everything is portable JSON.
- Delete `data/registry.json` (and optionally `data/projects/*.json`) to start
  fresh. The next launch will create an empty registry.
- The server also auto-migrates a legacy single-project `data/project.json` into
  the multi-project layout on first launch, if that file exists.

## API surface

All endpoints are under `/api/projects`. Responses are JSON.

| Method | Path | Purpose |
|---|---|---|
| `GET`    | `/api/projects` | List projects with stats (`total`, `done`, `openRisks`, `updatedAt`). |
| `POST`   | `/api/projects` | Create a project. Body: `{ name, color?, cloneFrom? }`. `cloneFrom` copies workstreams+milestones from another project. |
| `GET`    | `/api/projects/:slug` | Get one project's registry entry. |
| `PATCH`  | `/api/projects/:slug` | Rename / recolor / archive. Body: `{ name?, color?, archived? }`. |
| `DELETE` | `/api/projects/:slug` | Delete project and its exports. |
| `GET`    | `/api/projects/:slug/state` | Full project state, used by the UI. |
| `GET/POST/PATCH/DELETE` | `/api/projects/:slug/tasks[/:id]` | CRUD on tasks. |
| `GET/POST/PATCH/DELETE` | `/api/projects/:slug/risks[/:id]` | CRUD on risks. |
| `GET`    | `/api/projects/:slug/workstreams` | List workstreams (currently seeded via cloning; edited in the JSON). |
| `GET`    | `/api/projects/:slug/milestones` | List milestones. |
| `GET`    | `/api/projects/:slug/tags` | Distinct tags across the project. |

### Task shape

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
  "subtasks": [{ "id": "ST...", "text": "step 1", "done": true }]
}
```

Cancelled tasks additionally carry `cancelledReason` (required by the API; the UI
prompts for it). The field is cleared automatically when a cancelled task moves
back to an active status.

### Workstreams and milestones

Workstreams and milestones are not currently edited from the UI. Two ways to
manage them:

- **Clone at project creation.** Pass `cloneFrom: "<slug>"` when creating a
  project to inherit its workstream and milestone structure (empty tasks / risks).
- **Edit the JSON.** Stop the server, edit `data/projects/<slug>.json`, restart.
  The `workstreams` and `milestones` arrays use short IDs (`WS1`, `M2`, ...) that
  tasks reference.

## Deployment

The recommended shape is a systemd service (or equivalent) on any small VM,
container, or workspace with Node 18+:

```ini
# /etc/systemd/system/project-tracker.service
[Unit]
Description=Project Tracker
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/project-tracker
ExecStart=/usr/bin/node server.js
Environment=PORT=4173
Environment=HOST=0.0.0.0
Restart=on-failure
User=tracker
Group=tracker

[Install]
WantedBy=multi-user.target
```

If you want TLS or a public hostname, front it with `nginx`, `caddy`, or
`traefik` and terminate TLS there. The app itself is plain HTTP.

### Container

`node:20-alpine` (or any Node 18+ base) is sufficient. Something like:

```dockerfile
FROM node:20-alpine
WORKDIR /app
COPY server.js package.json ./
COPY public ./public
EXPOSE 4173
CMD ["node", "server.js"]
```

Mount `/app/data` as a volume so state persists across restarts. `exports/` is
regenerated and does not need to be mounted.

## Environment variables

| Var | Default | Notes |
|---|---|---|
| `PORT` | `4173` | Listening port. |
| `HOST` | `0.0.0.0` | Listening interface. |

There are no other secrets or configuration.

## Backing up

`data/` is the source of truth. `tar czf backup.tgz data/` is a complete backup.
Restoring is `tar xzf backup.tgz` next to `server.js`. No migrations to run.

## Notes

- Fonts (Geist / Geist Mono) are loaded from Google Fonts. The app degrades to
  system sans-serif if that CDN is unreachable. Nothing else calls the internet.
- The Coder wordmark SVGs under `public/brand/` are decorative. Replace them
  freely if you fork this for another brand.
- Static assets are served with `Cache-Control: no-cache` so edits during
  development show up immediately without a hard reload.
