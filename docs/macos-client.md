# macOS native client

Draft SwiftUI app under [`macos/`](../macos/). Companion to the Node server and PWA — not a replacement.

## Goals

- Run **standalone** on one Mac with no server.
- Optionally **connect** to a central Sorties instance (`/api/v1`).
- Stay usable **offline**; sync automatically when the network (and server) return.

## Architecture

```
┌─────────────────────────────────────────────┐
│                 Sorties.app                 │
│  SwiftUI  ·  AppModel  ·  Reachability      │
└───────────────┬─────────────────────────────┘
                │
        ┌───────▼────────┐
        │  LocalStore    │  ~/Library/Application Support/Sorties/
        │  registry.json │  projects/<slug>.json
        │  pending.json  │  etags.json · session.json
        └───────┬────────┘
                │ offline-first
        ┌───────▼────────┐
        │  SyncEngine    │  mirrors lib/offline-sync.js
        └───────┬────────┘
                │ when connected + online
        ┌───────▼────────┐
        │ SortiesAPIClient│  Authorization: Bearer
        │  If-Match/ETag │  GET …/state, CRUD collections
        └───────┬────────┘
                │
        ┌───────▼────────┐
        │ Sorties server │  server.js  ·  /api/v1
        └────────────────┘
```

## Local document shape

Identical to the server project document (see [api.md](api.md)):

```json
{
  "meta": { "title": "…", "updatedAt": "…", "seq": { "task": 0, "risk": 0, "workstream": 0, "milestone": 0, "subtask": 0 } },
  "tags": [],
  "workstreams": [],
  "milestones": [],
  "tasks": [],
  "risks": []
}
```

Standalone creates use temporary ids `local:<uuid>`. After a successful `POST` to the server, `SyncEngine` remaps those ids (and references such as `workstream` / `milestone`) to server-owned `T` / `R` / `WS` / `M` / `ST` ids.

## Sync rules (pinned by CI)

Reference code: [`lib/offline-sync.js`](../lib/offline-sync.js). Tests: [`test/offline-sync.test.js`](../test/offline-sync.test.js).

| Step | Rule |
|---|---|
| Local write | Always applied immediately to the JSON document. |
| Queue | Connected mode appends `{ op, collection, id\|tempId, body, baseEtag }`. |
| Flush | `POST` / `PATCH` / `DELETE` under `/api/v1/projects/:slug/…` with optional `If-Match`. |
| Temp ids | Client-supplied `id` is stripped on create (server-owned). Mapping stored locally. |
| Pull merge | Remote state wins except: pending temp creates, pending deletes, and fields covered by pending patches. |
| `412` | Retry when remote change does not overlap the patch; otherwise record a conflict for the UI. |

## Auth

- Password: `POST /api/v1/auth/login` → store opaque bearer (draft: `session.json`; Keychain planned).
- OIDC (Authelia / Keycloak): open `/api/v1/auth/oidc/start?redirect=` in `ASWebAuthenticationSession`, capture `token` from the `/login?token=` callback — not wired in this draft yet.
- Legacy `API_TOKEN` works as a bearer if the operator pastes it (same as MCP / scripts).

## Building

See [`macos/README.md`](../macos/README.md). The Linux CI image does not compile Swift; protocol coverage runs via `npm test`.
