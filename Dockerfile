FROM node:20-alpine
WORKDIR /app
# openapi.yaml is required at runtime: the server serves it at GET /openapi.yaml.
COPY server.js package.json README.md openapi.yaml ./
COPY public ./public
COPY docs ./docs
# data/ and exports/ live outside the image; mount data/ as a volume.
VOLUME ["/app/data"]
EXPOSE 4173
ENV PORT=4173 HOST=0.0.0.0
# Unauthenticated by default, exactly as the app has always behaved. Set
# API_TOKEN to require `Authorization: Bearer <token>` on /api/v1/**.
# /healthz stays open either way, which is what this probe relies on.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:4173/healthz || exit 1
CMD ["node", "server.js"]
