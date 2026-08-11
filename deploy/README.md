# Deployment

One container image, three common runtimes. The app is a long-lived Node 22.5+
HTTP process. Durable state under `DATA_DIR` (default `/app/data`) is:

- JSON project documents (`registry.json`, `projects/*.json`, …)
- SQLite auth/ACL database (`tracker.db`, plus WAL/SHM siblings)

| Target | Where |
|---|---|
| **Docker / Compose** | [`docker/`](../docker/) |
| **Kubernetes (Helm)** | [`helm/sortie/`](../helm/sortie/) |
| **Container serverless** | [`serverless/`](serverless/) |

## Hard rule: one writer

Project concurrency locks are **in-process**, and SQLite expects a **single
writer**. Two replicas sharing one volume will drop writes and can corrupt
`tracker.db`. Keep Compose at one container, Helm at `replicas: 1` /
`strategy: Recreate`, and serverless at max scale / desired count `1`.

## Quick links

```sh
# Homelab Compose (from repo root)
docker compose -f docker/docker-compose.yml up -d --build

# Build image
docker build -f docker/Dockerfile -t sortie:local .

# Helm (homelab)
helm upgrade --install sortie ./helm/sortie -n sortie --create-namespace \
  -f helm/sortie/values-homelab.yaml
```

Image name is **`sortie`** (formerly `project-tracker`).

AWS GovCloud EKS: [`docs/govcloud/`](../docs/govcloud/) and
[`helm/sortie/values-govcloud.yaml`](../helm/sortie/values-govcloud.yaml).

## Container serverless

Templates under [`serverless/`](serverless/):

- **`cloud-run.yaml`** — Cloud Run / Knative Service, `maxScale: 1`
- **`ecs-task-definition.json`** — ECS Fargate task with an EFS volume on `/app/data`

Replace placeholders before apply. Do not put this workload on Lambda unchanged.

## Environment

Same variables as the bare process (see root README and
[`docker/.env.example`](../docker/.env.example)).
