# Deployment adapters

Sorties keeps application behavior independent from its storage backends.
The default distribution is a persistent container:

- `server.js` starts a Node HTTP listener, and also exports `init()` and
  `requestHandler` for other process managers.
- `lib/storage.js` implements the async document-store contract and defaults to
  filesystem JSON under `DATA_DIR`.
- `lib/db.js` implements the async identity-store contract and defaults to
  SQLite at `DATA_DIR/tracker.db`.

Optional adapters may be injected without modifying application code:

| Variable | Contract |
|---|---|
| `SORTIE_DOCUMENT_STORE` | Module exporting `ensureReady`, `getDoc`, `putDoc`, `listKeys`, and `delDoc` |
| `SORTIE_IDENTITY_STORE` | Module exporting `ensureReady`, `all`, `get`, `run`, and `close` |

Paths may be absolute or relative to the application root. All methods are
asynchronous. A document adapter should also export a descriptive `BACKEND`
value. Identity SQL uses `?` placeholders; adapters for databases using numbered
parameters are responsible for translating them.

Docker Compose and Kubernetes use the defaults with a persistent volume mounted
at `/app/data`. Temporary filesystem storage is not safe. Run exactly one
writer against a given data volume.
