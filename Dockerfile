FROM node:22-alpine
WORKDIR /app
# openapi.yaml is required at runtime: the server serves it at GET /openapi.yaml.
COPY server.js package.json README.md openapi.yaml ./
COPY lib ./lib
COPY public ./public
COPY docs ./docs
# data/ and exports/ live outside the image; mount data/ as a volume.
# Auth/ACL state is SQLite at data/tracker.db; project documents remain JSON.
VOLUME ["/app/data"]
EXPOSE 4173
ENV PORT=4173 HOST=0.0.0.0
# Unauthenticated by default, exactly as the app has always behaved. Set
# API_TOKEN and/or create users (AUTH_REQUIRED / BOOTSTRAP_ADMIN_*) to require
# a bearer session on /api/v1/**. /healthz stays open either way.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:4173/healthz || exit 1
CMD ["node", "server.js"]
