# Runbook 3 — deploy to AWS GovCloud EKS

Takes the Helm chart at `helm/sortie/` (start from `values-govcloud.yaml`) to a
working, hardened GovCloud deployment. Run after runbooks 1 and 2.

The YAML here shows the *shape* of what is needed. Every ARN, key ID,
certificate, subnet, and storage class must be replaced with real values from
your environment — this was written without GovCloud access. Prefer setting
fields via Helm values overlays rather than forking templates.

---

## ⚠️ Two warnings before you start

**1. Default chart values deploy an application with no authentication.**
`extraEnv` and secrets are empty until you set them (see
`helm/sortie/values-govcloud.yaml` for the intended Auth/OIDC placeholders).
`helm upgrade --install` without those values yields a fully open tracker where
anyone who can reach the ingress has full read/write access to every project.
Do not expose a network path that reaches controlled data until step 5 is done.

**2. `replicas: 1` is a correctness requirement, not a cost decision.**
Project write locks are an in-process mutex, and SQLite expects a single writer.
Two replicas against the same volume will corrupt authentication state and
silently lose project writes. The chart hard-codes `replicas: 1` and
`strategy: Recreate`, and fails render if `replicaCount > 1`. Still consider an
admission policy (Kyverno/OPA) that pins the replica count, and never attach an
HPA.

**ARN partition:** GovCloud uses `arn:aws-us-gov:`, not `arn:aws:`. This is the
single most common copy-paste failure in GovCloud manifests. Every ARN below is
written with the correct partition — preserve it.

---

## Prerequisites to verify in-environment

Confirm each of these before writing any YAML. The manifests assume all of them.

| Requirement | How to check |
|---|---|
| EKS cluster reachable, correct context | `kubectl config current-context` |
| **EBS CSI driver** addon installed | `kubectl get pods -n kube-system -l app=ebs-csi-controller` |
| EBS CSI driver has its own IRSA role | `AmazonEBSCSIDriverPolicy` attached; check the controller SA annotation |
| **AWS Load Balancer Controller** installed | `kubectl get deploy -n kube-system aws-load-balancer-controller` |
| Cluster OIDC provider exists (needed for IRSA) | `aws eks describe-cluster --name <c> --query cluster.identity.oidc.issuer` |
| **Secrets encryption with a KMS CMK** enabled on the cluster | `aws eks describe-cluster --name <c> --query cluster.encryptionConfig` |
| An ACM certificate in **GovCloud** for your hostname | `aws acm list-certificates --region us-gov-west-1` |
| A KMS CMK for EBS encryption | `aws kms list-aliases --region us-gov-west-1` |
| ECR repository, and whether node roles can pull | `aws ecr describe-repositories --region us-gov-west-1` |
| Which base images are approved | Your organization's policy — see step 1 |
| Which TLS policies are FIPS-validated in region | `aws elbv2 describe-ssl-policies --region us-gov-west-1` |

If the EBS CSI driver or the load balancer controller is missing, install those
first. Neither is present by default on all EKS versions, and the manifests here
will hang in `Pending` without them.

---

## Step 1 — build and push the image

**Replace the base image.** `docker/Dockerfile` uses `FROM node:22-alpine`, a
floating Docker Hub tag with no digest pin. For a regulated environment this
fails supply-chain provenance — you cannot reproduce a build or prove which CVE
set shipped. Alpine/musl is also awkward where FIPS-validated crypto is
required, and this application uses `node:crypto` for session token generation
and password hashing.

Move to an approved, digest-pinned base — Iron Bank, Chainguard, or
UBI9-minimal plus Node, per your organization's policy:

```dockerfile
FROM <approved-registry>/nodejs:22@sha256:<digest>
```

Add provenance labels, which are absent today:

```dockerfile
LABEL org.opencontainers.image.source="https://github.com/ausbru87/sortie" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.vendor="<your org>"
```

Then build and push:

```sh
ACCOUNT=<your-account-id>
REGION=us-gov-west-1
REPO=$ACCOUNT.dkr.ecr.$REGION.amazonaws.com/sortie

aws ecr get-login-password --region $REGION \
  | docker login --username AWS --password-stdin $ACCOUNT.dkr.ecr.$REGION.amazonaws.com

docker build -f docker/Dockerfile -t $REPO:$(git rev-parse --short HEAD) .
docker push $REPO:$(git rev-parse --short HEAD)

# Capture the digest — deploy by digest, never by tag.
aws ecr describe-images --repository-name sortie --region $REGION \
  --image-ids imageTag=$(git rev-parse --short HEAD) \
  --query 'imageDetails[0].imageDigest' --output text
```

Enable ECR image scanning on push, and gate the pipeline on the result.

**There is no build workflow, and no `.github/` directory at all.** Runbook 1
step 4 adds a test-only `ci.yml`. If you want CI to build and push the image too,
that job needs writing — and in GovCloud it likely needs a self-hosted runner or
an OIDC-federated role rather than long-lived access keys.

---

## Step 2 — namespace with Pod Security Admission

The chart can create a Namespace (`namespace.create: true`) but defaults do not
set PSA labels. Nothing enforces the pod security settings the Deployment
specifies until you add them (via `namespace.labels` or an external Namespace
manifest). Example:

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: project-tracker
  labels:
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: latest
    pod-security.kubernetes.io/audit: restricted
    pod-security.kubernetes.io/warn: restricted
```

**`restricted` will reject the current pod spec** until step 6 adds
`seccompProfile` and flips `readOnlyRootFilesystem` to `true`. That is the
point — apply the namespace first so the enforcement is real, then fix the
Deployment until it is admitted.

---

## Step 3 — storage

Default chart values leave `persistence.storageClassName` empty, so the PVC
binds to whatever cluster default exists — often the deprecated in-tree `gp2`,
or nothing at all on clusters with no default. Set it in
`values-govcloud.yaml` and/or create an explicit class:

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: tracker-gp3-encrypted
provisioner: ebs.csi.aws.com
parameters:
  type: gp3
  encrypted: "true"
  kmsKeyId: arn:aws-us-gov:kms:us-gov-west-1:<account>:key/<key-id>
reclaimPolicy: Retain
allowVolumeExpansion: true
volumeBindingMode: WaitForFirstConsumer
```

Four things matter here:

- **`encrypted: "true"` with an explicit CMK.** GovCloud baselines generally
  mandate CMK-encrypted EBS. The default `alias/aws/ebs` key may not satisfy a
  requirement for a customer-managed key.
- **`volumeBindingMode: WaitForFirstConsumer` is not optional.** EBS volumes are
  AZ-bound. With `Immediate` binding the volume can be provisioned in an AZ
  where the pod cannot schedule, and combined with `strategy: Recreate` a node
  replacement in another AZ leaves the pod permanently `Pending`.
- **`reclaimPolicy: Retain`** so a deleted PVC does not destroy the data.
- **`allowVolumeExpansion: true`** because 1Gi will not last and you cannot add
  this retroactively to a bound class.

Then update the PVC to reference it and raise the size — 1Gi is below the
practical gp3 unit and leaves no headroom:

```yaml
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: tracker-gp3-encrypted
  resources:
    requests:
      storage: 20Gi
```

Keep `ReadWriteOnce`. Do **not** switch to a multi-attach mode — see warning 2.

**Do not substitute EFS.** It would relax the AZ-binding problem, and
`deploy/README.md` suggests it for the ECS path, but SQLite over NFS has known
locking hazards. `tracker.db` holds all authentication state.

---

## Step 4 — ServiceAccount

Chart defaults leave `serviceAccount.create: false`, so the pod runs as the
namespace `default` SA with an auto-mounted API token it never uses unless you
enable the chart SA (see commented block in `values-govcloud.yaml`). Example:

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: project-tracker
  namespace: project-tracker
  # Only if the pod needs AWS APIs — e.g. Secrets Manager via CSI, or S3 backups.
  # ECR pulls use the node role and do NOT require this.
  # annotations:
  #   eks.amazonaws.com/role-arn: arn:aws-us-gov:iam::<account>:role/project-tracker
automountServiceAccountToken: false
```

The application makes no Kubernetes API calls, so the token is pure attack
surface. Reference the SA from the pod spec and keep
`automountServiceAccountToken: false` there too.

---

## Step 5 — secrets and the auth environment

**This is the step that closes warning 1.** Set `extraEnv` / `existingSecret`
(see `helm/sortie/values-govcloud.yaml` and `helm/sortie/values.yaml`).

At minimum, `AUTH_REQUIRED=1` must be set. Without it, and with no users in the
database, the application is open.

The chart can optionally create a Secret from `secret.*` values for
bootstrapping — treat that as a footgun in GovCloud. Prefer external secret
material so credentials never exist as plaintext in values files:

- **AWS Secrets Manager via the Secrets Store CSI driver** (`secrets-store.csi.k8s.io`
  plus the AWS provider), mounted as files. Requires the IRSA role from step 4.
- **External Secrets Operator**, syncing into a Kubernetes Secret. Simpler, but
  the material still lands in etcd — acceptable only with cluster KMS envelope
  encryption confirmed.

Prefer **file-mounted** secrets over environment variables. Env vars are visible
in `docker inspect`, in `/proc/<pid>/environ`, and in crash dumps. Note the
application reads all configuration from `process.env`, so file-mounted secrets
need an entrypoint that exports them, or a small code change.

Variables that are real and read by the code:

| Variable | Purpose |
|---|---|
| `AUTH_REQUIRED=1` | Forces auth even before any user exists |
| `API_TOKEN` | Shared bearer; acts as instance admin. Used by MCP. |
| `BOOTSTRAP_ADMIN_USER` / `BOOTSTRAP_ADMIN_PASSWORD` | Creates the first admin on boot when the user table is empty |
| `OIDC_PROVIDER` | `keycloak` for this deployment. Also valid: `authelia`, `oidc`. **Not `github`** — removed in runbook 2. |
| `OIDC_ISSUER` | Keycloak realm URL, `https://<sso-host>/realms/<realm>`. Must be an in-boundary host. |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | IdP client credentials |
| `OIDC_REDIRECT_URI` | Must be `https://<host>/api/v1/auth/oidc/callback` and registered with the IdP |
| `DATA_DIR` / `EXPORTS_DIR` | Already set in the manifest |

**`SESSION_SECRET`, `APP_BASE_URL`, `AUTH_ALLOWED_DOMAINS`, and
`AUTH_ALLOWED_GROUPS` are documented in `README.md` but read by no code.**
Setting them does nothing. In particular, **do not assume
`AUTH_ALLOWED_GROUPS` restricts access** — group enforcement is not implemented.
Restrict access through IdP-side application assignment instead.

### Keycloak specifics

`OIDC_PROVIDER=keycloak` only affects the display name and the default scope set
(`openid profile email`); endpoint resolution is pure OIDC discovery against
`OIDC_ISSUER`, so a correct realm URL is the only thing that matters. Note that
`detectProvider()` (`lib/oidc.js:42-52`) infers `keycloak` from a `/realms/` path
even when `OIDC_PROVIDER` is unset, so an explicit value is belt-and-braces.

In the Keycloak client configuration:

- Set the valid redirect URI to exactly
  `https://<your-host>/api/v1/auth/oidc/callback`. The application also accepts a
  bare `/auth/callback` alias (`server.js:2586`) if a client was provisioned
  against the shorter path.
- Confidential client, standard flow, client authentication on — the application
  sends `client_secret` in the token exchange (`lib/oidc.js:177`).
- PKCE S256 is sent unconditionally for non-GitHub providers
  (`lib/oidc.js:150-153`), so enabling PKCE enforcement on the client is safe.
- The first user to sign in through OIDC is provisioned as **instance admin**
  (`provisionOidcUser()` in `lib/auth-routes.js:260-279`). Make sure that is the
  right person, and restrict the Keycloak client's assigned users/groups before
  exposing the ingress.
- **The `id_token` signature is not verified.** `oidcProfile()`
  (`lib/oidc.js:272-297`) decodes the JWT payload without checking the signature,
  and relies on the authorization-code flow plus the `userinfo` call for
  assurance. The nonce *is* checked when present. This is defensible for a
  confidential client over TLS, but if your controls require JWKS signature
  validation, it is not implemented — record it as a gap or add it.

---

## Step 6 — Deployment fixes

Working from `helm/sortie` values (and template overrides only if needed):

**Image** — replace `sortie:local` / `IfNotPresent`:

```yaml
image:
  repository: <account>.dkr.ecr.us-gov-west-1.amazonaws.com/sortie
  tag: sha256:<digest>
  pullPolicy: IfNotPresent   # correct when pinning by digest
```

**Pod securityContext** (`:23-27`) — add seccomp and the SA:

```yaml
      serviceAccountName: project-tracker
      automountServiceAccountToken: false
      terminationGracePeriodSeconds: 30
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
```

`seccompProfile` is absent today and its absence alone fails the `restricted`
Pod Security Standard.

**Container securityContext** (`:82-86`) — flip the root filesystem:

```yaml
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
            seccompProfile:
              type: RuntimeDefault
```

`readOnlyRootFilesystem: true` **requires** writable mounts for the paths the
application writes, or export generation crashes with `EROFS` on every project
save:

```yaml
          volumeMounts:
            - name: data
              mountPath: /app/data
            - name: exports
              mountPath: /app/exports
            - name: tmp
              mountPath: /tmp
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: tracker-data
        - name: exports
          emptyDir: {}
        - name: tmp
          emptyDir: {}
```

Runbook 2 item 7 covers the choice between an `emptyDir` and a PVC subdirectory
for `exports/` — those are **derived files containing full project content**, so
decide deliberately rather than defaulting to `emptyDir`.

**Probes** (`:87-100`) — add a startup probe:

```yaml
          startupProbe:
            httpGet: { path: /healthz, port: http }
            periodSeconds: 5
            failureThreshold: 30
```

`init()` regenerates exports for **every project** on boot
(`server.js:2670-2679`). On a large dataset that races the 10-second liveness
delay and can produce a restart loop. A startup probe removes the race and lets
you keep liveness aggressive.

Note that liveness and readiness currently hit the same endpoint, so a wedged
process that still listens is never removed from the Service before being
killed. Note too that `/healthz` deliberately reads no project data
(`server.js:2606`), so readiness reports Ready even if `DATA_DIR` is unmounted
or `tracker.db` cannot be opened. A deeper readiness endpoint would be a genuine
improvement; it does not exist today.

**Resources** (`:101-107`) — move to Guaranteed QoS and bound ephemeral storage:

```yaml
          resources:
            requests:
              cpu: "500m"
              memory: 512Mi
              ephemeral-storage: 1Gi
            limits:
              cpu: "500m"
              memory: 512Mi
              ephemeral-storage: 2Gi
```

Current values are Burstable (`50m`/`128Mi` requests against `1`/`512Mi`
limits). Guaranteed QoS avoids CPU-throttle-induced probe flapping and makes
eviction behaviour predictable. `ephemeral-storage` is unset today, which
matters if you keep `exports/` on an `emptyDir`. A 50m CPU request is optimistic
for a process that regenerates every export at boot.

---

## Step 7 — graceful shutdown (application code)

`server.js` registers **no signal handlers at all** — a grep for `SIGTERM`,
`SIGINT`, and `process.on` returns nothing, despite `STOPSIGNAL SIGTERM` in
`docker/Dockerfile`. Node's default action on SIGTERM is immediate exit.

Combined with `strategy: Recreate`, **every rollout is a hard kill.** In-flight
requests are dropped and the SQLite handle is never closed. `closeDb` is
exported at `server.js:2706` but never wired to a signal. With WAL-mode SQLite
this is usually recoverable, but a partially written project JSON or an
interrupted `writeFileAtomic` rename can lose data on any deploy or node drain.

This is the highest-risk correctness gap in the container posture. Add to
`server.js`, near the listener setup:

```js
function shutdown(signal) {
  console.log('[shutdown] ' + signal + ' received, draining');
  server.close(async () => {
    try { await closeDb(); } catch (e) { console.error('[shutdown] ' + e.message); }
    process.exit(0);
  });
  // Backstop: do not hang past the grace period.
  setTimeout(() => process.exit(1), 25000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
```

Keep the backstop below `terminationGracePeriodSeconds` (30 in step 6) so the
process exits on its own terms rather than being `SIGKILL`ed.

---

## Step 8 — Service and Ingress

The chart Service is already the right shape: ClusterIP, port 80 → named
target port `http`. No changes needed for an ALB with `target-type: ip`.

**Ingress must be enabled with real ALB annotations.** Defaults leave
`ingress.enabled: false`. `values-govcloud.yaml` turns it on with placeholder
ALB annotations — replace ARNs/subnets/hostname before apply, or the controller
will not produce a usable load balancer. Example shape:

Also note `cert-manager.io/cluster-issuer: letsencrypt` at line 13 is
**unusable in GovCloud** — public ACME endpoints are generally unreachable or
not approved. Use ACM.

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: project-tracker
  namespace: project-tracker
  annotations:
    alb.ingress.kubernetes.io/scheme: internal
    alb.ingress.kubernetes.io/target-type: ip
    alb.ingress.kubernetes.io/listen-ports: '[{"HTTPS":443}]'
    alb.ingress.kubernetes.io/ssl-redirect: "443"
    alb.ingress.kubernetes.io/certificate-arn: arn:aws-us-gov:acm:us-gov-west-1:<account>:certificate/<id>
    alb.ingress.kubernetes.io/ssl-policy: <FIPS-capable policy — verify in region>
    alb.ingress.kubernetes.io/healthcheck-path: /healthz
    alb.ingress.kubernetes.io/load-balancer-attributes: >-
      access_logs.s3.enabled=true,
      access_logs.s3.bucket=<log-bucket>,
      access_logs.s3.prefix=project-tracker
    # alb.ingress.kubernetes.io/wafv2-acl-arn: arn:aws-us-gov:wafv2:...
spec:
  ingressClassName: alb
  rules:
    - host: <your-host>
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: project-tracker
                port:
                  name: http
```

`scheme: internal` unless you have a specific, approved reason to be
internet-facing.

**Two things to reconcile:**

- **Access logging plus the session-token-in-URL problem.** Enabling
  `access_logs.s3` durably records request URLs. Runbook 2 item 4 explains that
  the OIDC callback puts a live 14-day session token in a redirect URL. Close
  that item before turning on access logs, or you are writing bearer credentials
  to S3.
- **Cleartext inside the VPC.** The application speaks plain HTTP and TLS
  terminates at the ALB, as `ingress.yaml:2` notes. If your controls require
  encryption in transit all the way to the workload, that means a service mesh
  with mTLS or backend HTTPS — neither of which this application supports
  natively.

Set `OIDC_REDIRECT_URI` to `https://<your-host>/api/v1/auth/oidc/callback` and
register exactly that with the IdP. The application also accepts a bare
`/auth/callback` alias (`server.js:2586`) for clients provisioned against the
shorter path.

---

## Step 9 — NetworkPolicy

There is no NetworkPolicy anywhere, so the namespace is default-allow
east-west — normally an explicit finding in a regulated review. Start from
default-deny and open only what is needed:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny
  namespace: project-tracker
spec:
  podSelector: {}
  policyTypes: [Ingress, Egress]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-alb-and-idp
  namespace: project-tracker
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: project-tracker
  policyTypes: [Ingress, Egress]
  ingress:
    - from:
        - ipBlock:
            cidr: <VPC or ALB subnet CIDR>
      ports:
        - port: 4173
  egress:
    # DNS
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
      ports:
        - { port: 53, protocol: UDP }
        - { port: 53, protocol: TCP }
    # The IdP issuer, and nothing else.
    - to:
        - ipBlock:
            cidr: <IdP CIDR>
      ports:
        - { port: 443, protocol: TCP }
```

After runbooks 1 and 2, the application's only legitimate egress is DNS plus the
configured OIDC issuer. That is a tight, verifiable policy — which is the point
of doing the egress work first.

Also consider a PodDisruptionBudget, but think it through: at `replicas: 1` a
PDB with `minAvailable: 1` **blocks node drains entirely**. That may be what you
want for a single-writer stateful workload, or it may block routine maintenance.
Decide deliberately.

---

## Step 10 — backup and restore

`data/` is the entire source of truth. There are no migrations to run.

```sh
# Backup
kubectl -n project-tracker exec deploy/project-tracker -- \
  tar czf - -C /app data > tracker-$(date +%Y%m%d).tgz

# Restore: scale to 0 first — never restore under a running writer.
kubectl -n project-tracker scale deploy/project-tracker --replicas=0
# ... restore into the PVC via a debug pod ...
kubectl -n project-tracker scale deploy/project-tracker --replicas=1
```

Better: EBS snapshots via the CSI driver's `VolumeSnapshot`, on a schedule, with
the snapshots KMS-encrypted under the same CMK. Note that a snapshot of a live
SQLite WAL is crash-consistent rather than transactionally clean — it will
recover on open, but a quiesced backup is stronger.

`exports/` is derived and needs no backup; it is regenerated on boot.

**Treat backups as controlled data.** They contain the full project content and
`tracker.db`. Same encryption, retention, and access controls as the volume.

---

## Verification

```sh
kubectl -n project-tracker get pod,pvc,svc,ingress
kubectl -n project-tracker describe pod -l app.kubernetes.io/name=project-tracker
```

Work down this list:

- [ ] PVC is `Bound` to the `gp3` encrypted class, not a default `gp2`
- [ ] Pod is admitted under `restricted` PSA — if it was rejected, step 6 is incomplete
- [ ] Pod runs as uid 1000 with a read-only root filesystem
- [ ] `automountServiceAccountToken: false`, and no `default` SA in use
- [ ] `AUTH_REQUIRED=1` is set — **verify by curling the API unauthenticated and confirming 401**
- [ ] `curl -fsS https://<host>/healthz` returns `{"status":"ok",...}`
- [ ] `/auth/login` redirects to the IdP and a full round-trip succeeds
- [ ] Security headers present on `/`, `/app.js`, `/api/v1/meta` (runbook 2 item 3)
- [ ] Browser devtools shows **zero** off-origin requests in a fresh profile (runbook 2 items 1-2)
- [ ] Classification banner renders on `/login` in a fresh profile (runbook 2 item 5)
- [ ] `kubectl rollout restart` completes without dropped requests or SQLite errors — confirms step 7
- [ ] Data survives `kubectl delete pod` and the pod rescheduling
- [ ] NetworkPolicy blocks egress to an arbitrary external host from inside the pod
- [ ] ALB access logs are landing in S3 **and** contain no `?token=` values

The unauthenticated-API check is the one not to skip. It is the difference
between a deployment and an incident.
