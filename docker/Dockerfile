# Portable runtime image for Docker, Compose, Kubernetes, and container
# serverless platforms (Cloud Run, ECS Fargate, Knative, etc.).
#
# Build from the repo root (context = .):
#   docker build -f docker/Dockerfile -t sortie:local .
#
# Durable state lives under DATA_DIR (default /app/data): JSON project docs
# plus SQLite auth/ACL state at data/tracker.db. Mount a volume there.
# Do not run more than one replica against the same volume — project write
# locks are in-process, and SQLite expects a single writer.
FROM node:22-alpine

WORKDIR /app

# openapi.yaml is required at runtime: the server serves it at GET /openapi.yaml.
# lib/ holds auth, OIDC, ACLs, and the SQLite helper (Node 22.5+ node:sqlite).
COPY server.js package.json README.md openapi.yaml ./
COPY lib ./lib
COPY public ./public
COPY docs ./docs

# Pre-create writable dirs so the non-root user can use them when no volume
# is mounted (ephemeral / demo). Production should bind-mount or attach a PVC
# at /app/data.
RUN mkdir -p /app/data /app/exports \
  && chown -R node:node /app

USER node

VOLUME ["/app/data"]

EXPOSE 4173

ENV PORT=4173 \
    HOST=0.0.0.0 \
    NODE_ENV=production \
    DATA_DIR=/app/data \
    EXPORTS_DIR=/app/exports

# /healthz is unauthenticated and reads no project data — safe for probes even
# when auth is on or a project file is corrupt. Node is used instead of
# wget/curl so the probe works on every Node base image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||4173)+'/healthz',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

STOPSIGNAL SIGTERM

CMD ["node", "server.js"]
