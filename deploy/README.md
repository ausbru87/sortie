# Deployment

One container image, three common runtimes. The app is a long-lived Node 22.5+
HTTP process. Durable state under `DATA_DIR` (default `/app/data`) is:

- JSON project documents (`registry.json`, `projects/*.json`, …)
- SQLite auth/ACL database (`tracker.db`, plus WAL/SHM siblings)

That shape is what every target below assumes.

| Target | How | Durable state |
|---|---|---|
| **Docker / Compose** | `docker compose up -d --build` | Named volume on `/app/data` |
| **Kubernetes** | Manifests in [`k8s/`](k8s/) | PVC, `ReadWriteOnce`, **1 replica** |
| **Container serverless** | Same image on Cloud Run, ECS Fargate, Knative | Mount a volume (EFS / Filestore / CSI) at `/app/data`, **max 1 writer** |

Native FaaS (AWS Lambda, Azure Functions) is a poor fit without rewriting
persistence: the process model, cold starts, and ephemeral `/tmp` do not match
atomic JSON renames or a durable SQLite file. Prefer a container platform that
keeps the image and adds a volume.

## Hard rule: one writer

Project concurrency locks are **in-process**, and SQLite expects a **single
writer**. Two replicas sharing one volume will drop writes and can corrupt
`tracker.db`. Keep:

- Compose / Docker: a single container
- Kubernetes: `replicas: 1` and `strategy: Recreate` (already set)
- Serverless: `maxScale` / desired count `1`, or an exclusive volume

`exports/` is derived and does not need a volume.

## Build the image

```sh
docker build -t project-tracker:local .
```

The image is `node:22-alpine`, runs as the non-root `node` user, and includes
`lib/` (auth, OIDC, ACLs, SQLite). Push to whatever registry your cluster or
serverless platform uses, then point the manifests at that tag.

## Docker Compose

From the repo root:

```sh
docker compose up -d --build

# shared bearer for MCP / automation:
API_TOKEN=secret docker compose up -d

# or bootstrap the first admin on an empty volume:
BOOTSTRAP_ADMIN_USER=admin BOOTSTRAP_ADMIN_PASSWORD='…' \
  AUTH_REQUIRED=1 docker compose up -d
```

Open <http://localhost:4173>. State (JSON + `tracker.db`) lives in the
`tracker-data` volume. Pass `OIDC_*` / `GITHUB_*` the same way when wiring SSO;
`OIDC_REDIRECT_URI` must match the URL browsers actually use.

## Kubernetes

```sh
# after pushing project-tracker:<tag> and editing image: in deployment.yaml
kubectl apply -f deploy/k8s/namespace.yaml
kubectl apply -f deploy/k8s/pvc.yaml
# optional secrets — copy secret.example.yaml and fill values first:
# kubectl apply -f deploy/k8s/secret.yaml
kubectl apply -f deploy/k8s/deployment.yaml
kubectl apply -f deploy/k8s/service.yaml
# optional TLS edge (set host + uncomment TLS):
# kubectl apply -f deploy/k8s/ingress.yaml
```

Probes hit `GET /healthz` (open even when auth is on). Terminate TLS at Ingress
/ gateway; the container speaks plain HTTP. For OIDC, set
`OIDC_REDIRECT_URI` to `https://<public-host>/api/v1/auth/oidc/callback` and
uncomment the auth env block in `k8s/deployment.yaml`.

## Container serverless

Templates under [`serverless/`](serverless/):

- **`cloud-run.yaml`** — Cloud Run / Knative Service, `maxScale: 1`
- **`ecs-task-definition.json`** — ECS Fargate task with an EFS volume on `/app/data`

Replace `ACCOUNT_ID`, `REGION`, `PROJECT`, image tags, and filesystem IDs before
apply. On AWS, pair the task with a Service desired count of `1` behind an ALB
(or ECS Express Mode). Do not put this workload on Lambda unchanged.

## Environment

Same variables as the bare process (see root README). In containers the useful
ones are:

| Var | Notes |
|---|---|
| `PORT` / `HOST` | Default `4173` / `0.0.0.0` |
| `DATA_DIR` | Mount point for JSON + `tracker.db` (`/app/data`) |
| `EXPORTS_DIR` | Ephemeral is fine (`/app/exports`) |
| `API_TOKEN` | Shared bearer; instance admin when multi-user is on |
| `AUTH_REQUIRED` | `1` forces auth even before any user exists |
| `BOOTSTRAP_ADMIN_USER` / `BOOTSTRAP_ADMIN_PASSWORD` | First admin on empty DB |
| `OIDC_*` / `GITHUB_*` | SSO; redirect URI must be the public HTTPS callback |
| `CORS_ORIGIN` | Only if a separate origin hosts a client |

## systemd (non-container)

Still fine on a small VM with Node 22.5+ — see the root README. Prefer the
container path when you want the same artifact on Docker, Kubernetes, and
serverless platforms.
