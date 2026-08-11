# Docker / Compose

Homelab and single-host deploy for Sorties. One replica, durable volume on
`/app/data` (JSON project docs + SQLite `tracker.db`).

Image name is **`sortie`** (formerly `project-tracker`).

## Build and run

From the **repo root** (build context is the repository, not `docker/`):

```sh
docker compose -f docker/docker-compose.yml --env-file docker/.env up -d --build
```

If `docker/.env` is missing, copy the example first (see Auth below). Open
<http://localhost:4173> (or the aquarius LAN IP on port 4173). State lives in
the Compose volume `tracker-data`.

Build the image alone:

```sh
docker build -f docker/Dockerfile -t sortie:local .
```

## Auth / multi-user (local testing)

1. Copy [`.env.example`](.env.example) → `docker/.env` and set
   `AUTH_REQUIRED=1` plus `BOOTSTRAP_ADMIN_*` (demo values are in the example).
2. Recreate so bootstrap runs (identity DB empty → creates the admin; existing
   project JSON in the volume is kept; admin is granted owner on existing
   sorties):

```sh
docker compose -f docker/docker-compose.yml --env-file docker/.env up -d --build --force-recreate
```

3. Open `/login` with the demo accounts:

| User | Password | Role |
|---|---|---|
| `admin` | `admin` | instance admin (bootstrap) |
| `user1` | `password` | member (seed after boot) |
| `user2` | `password` | member |
| `user3` | `password` | member |

Use **Admin → Users** / **Sortie members** to change roles and memberships.
Exercise ACL in a second browser profile.

Bootstrap is a no-op if `tracker.db` already has users. To re-bootstrap while
**keeping** project JSON, delete only the identity DB inside the volume and
recreate:

```sh
docker compose -f docker/docker-compose.yml --env-file docker/.env exec -T tracker \
  sh -c 'rm -f /app/data/tracker.db /app/data/tracker.db-wal /app/data/tracker.db-shm'
docker compose -f docker/docker-compose.yml --env-file docker/.env up -d --build --force-recreate
# then seed user1–user3 (see scripts note / Admin UI)
```

`docker compose … down -v` also re-bootstraps but **deletes** project data.

Seed members after a fresh bootstrap:

```sh
./docker/seed-demo-users.sh
```

That creates `user1`–`user3` / `password` and adds them as editors on `fed-team` when present.

For a fuller **US PubSec sales** sandbox (SE + 2 AEs + Partner Manager, team /
demo / collateral sorties, and three deal sorties):

```sh
./docker/seed-pubsec-sales.sh
```

| User | Password | Role in the fixture |
|---|---|---|
| `morgan` | `password` | Solutions Engineer |
| `avery` | `password` | Account Executive |
| `jordan` | `password` | Account Executive |
| `casey` | `password` | Partner Manager |

Automated use-case coverage: `node --test test/pubsec-sales.test.js`.

`OIDC_REDIRECT_URI` must match the URL browsers actually use when wiring
Keycloak or Authelia (see root README).

## One writer

Do not `compose up --scale tracker=N`. Project locks are in-process and SQLite
needs a single writer.

## Related

- Kubernetes: [`../helm/sortie/`](../helm/sortie/)
- Deployment index: [`../deploy/README.md`](../deploy/README.md)
