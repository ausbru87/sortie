# Docker / Compose

Homelab and single-host deploy for Sorties. One replica, durable volume on
`/app/data` (JSON project docs + SQLite `tracker.db`).

Image name is **`sortie`** (formerly `project-tracker`).

## Build and run

From the **repo root** (build context is the repository, not `docker/`):

```sh
docker compose -f docker/docker-compose.yml up -d --build
```

Open <http://localhost:4173>. State lives in the Compose volume `tracker-data`.

Build the image alone:

```sh
docker build -f docker/Dockerfile -t sortie:local .
```

## Auth / OIDC

Copy [`.env.example`](.env.example) to `docker/.env` (or export vars) and set
what you need:

```sh
# shared bearer for MCP / automation
API_TOKEN=secret docker compose -f docker/docker-compose.yml up -d

# bootstrap the first admin on an empty volume
BOOTSTRAP_ADMIN_USER=admin BOOTSTRAP_ADMIN_PASSWORD='…' \
  AUTH_REQUIRED=1 docker compose -f docker/docker-compose.yml up -d
```

`OIDC_REDIRECT_URI` must match the URL browsers actually use. Keycloak and
Authelia are both supported via `OIDC_*` (see root README).

## One writer

Do not `compose up --scale tracker=N`. Project locks are in-process and SQLite
needs a single writer.

## Related

- Kubernetes: [`../helm/sortie/`](../helm/sortie/)
- Deployment index: [`../deploy/README.md`](../deploy/README.md)
