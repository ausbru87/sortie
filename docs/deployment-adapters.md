# Deployment adapters

Sorties keeps application behavior independent from its runtime and storage.
The personal distribution uses the adapters suited to a persistent container:

- `server.js` starts a Node HTTP listener, and also exports `init()` and
  `requestHandler` for other runtimes.
- `lib/storage.js` implements the async document-store contract and defaults to
  filesystem JSON under `DATA_DIR`.
- `lib/db.js` implements the async identity-store contract and defaults to
  SQLite at `DATA_DIR/tracker.db`.

Downstream distributions may inject adapters without modifying application
code:

| Variable | Contract |
|---|---|
| `SORTIE_DOCUMENT_STORE` | Module exporting `ensureReady`, `getDoc`, `putDoc`, `listKeys`, and `delDoc` |
| `SORTIE_IDENTITY_STORE` | Module exporting `ensureReady`, `all`, `get`, `run`, and `close` |

Paths may be absolute or relative to the application root. All methods are
asynchronous. A document adapter should also export a descriptive `BACKEND`
value. Identity SQL uses `?` placeholders; adapters for databases using numbered
parameters are responsible for translating them.

Docker Compose and Kubernetes continue using the defaults with a persistent
volume mounted at `/app/data`. Serverless downstreams must provide persistent
implementations for both contracts; temporary filesystem storage is not safe.
