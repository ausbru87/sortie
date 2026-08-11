# Helm chart: `sortie`

Kubernetes deploy for Sorties. Image default is **`sortie`** (formerly
`project-tracker`). Exactly **one replica** — project write locks are
in-process and SQLite needs a single writer.

## Install

From the repo root:

```sh
# Homelab / local image
helm upgrade --install sortie ./helm/sortie -n sortie --create-namespace \
  -f helm/sortie/values-homelab.yaml

# GovCloud EKS (fill placeholders in values-govcloud.yaml or --set)
helm upgrade --install sortie ./helm/sortie -n sortie --create-namespace \
  -f helm/sortie/values-govcloud.yaml \
  --set image.repository=... --set image.tag=...
```

Render without applying:

```sh
helm template sortie ./helm/sortie -f helm/sortie/values-homelab.yaml
```

## Values overlays

| File | Use |
|---|---|
| [`values.yaml`](values.yaml) | Portable defaults (ingress off, local image name) |
| [`values-homelab.yaml`](values-homelab.yaml) | Local image / `IfNotPresent`, smaller PVC |
| [`values-govcloud.yaml`](values-govcloud.yaml) | ECR / storage class / ALB / auth placeholders |

GovCloud hardening beyond these values (PSA, IRSA, digest pins, ALB access
logs) is documented in [`docs/govcloud/eks-deployment.md`](../../docs/govcloud/eks-deployment.md).
Structure the values so those can be set without forking templates.

## Secrets

- Prefer `existingSecret` (External Secrets / sealed secrets / `kubectl create secret`).
- Optional chart-managed Secret via `secret.create: true` for bootstrapping only.
- Keys: `api-token`, `bootstrap-admin-user`, `bootstrap-admin-password`,
  `oidc-client-id`, `oidc-client-secret`.

## Related

- Container image / Compose: [`../../docker/`](../../docker/)
- Deployment index: [`../../deploy/README.md`](../../deploy/README.md)
