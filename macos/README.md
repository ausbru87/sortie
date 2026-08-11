# Sorties for macOS (draft)

Native SwiftUI client for Sorties. Lives in-repo beside the Node server and PWA.

## Modes

| Mode | Behaviour |
|---|---|
| **Standalone** (default) | All data under `~/Library/Application Support/Sorties/`. No server required. Fully offline. |
| **Connected** | Same local store is offline-first. Optional central Sorties server (`/api/v1`). Mutations queue while offline and flush on reconnect using `ETag` / `If-Match`. |

You can start standalone and attach a server later (or detach again). Local JSON mirrors the server project document shape, so exports are compatible with `data/projects/*.json`.

## Open in Xcode

Requires macOS 14+ and Xcode 15+.

```sh
open macos/Sorties.xcodeproj
```

Then select the **Sorties** scheme and Run.

Local networking to `http://localhost:4173` is allowed via App Transport Security (`NSAllowsLocalNetworking`).

## Layout

```
macos/
  Sorties.xcodeproj/          # Xcode project
  Sorties/
    SortiesApp.swift          # @main
    Info.plist
    Models/                   # API-compatible Codable models
    Storage/LocalStore.swift  # Application Support JSON store
    Sync/SyncEngine.swift     # offline queue + merge (mirrors lib/offline-sync.js)
    API/SortiesAPIClient.swift
    Services/                 # AppModel, reachability
    Views/                    # Ops Board, Sortie detail, sheets
```

## Sync protocol

Documented in [`docs/macos-client.md`](../docs/macos-client.md). The reference implementation exercised by CI is [`lib/offline-sync.js`](../lib/offline-sync.js) (`npm test` → `test/offline-sync.test.js`). The Swift `SyncEngine` follows the same rules:

1. Apply every edit to the local project document immediately.
2. In connected mode, append a pending mutation (`create` / `patch` / `delete`).
3. When online, drain the queue with bearer auth + optional `If-Match`.
4. On `412`, rebase non-overlapping fields or surface a conflict.
5. Pull `GET /projects/:slug/state` and merge while preserving pending local-only rows (`local:<uuid>` temp ids).

## Product vocabulary

UI copy uses Sorties language (Sortie, Objective, Check, Track, Waypoint, Hazard, Ready Room). API paths and JSON fields stay `project` / `task` / … for compatibility.

## Status

Draft / prototyping. Next iterations: OIDC via `ASWebAuthenticationSession`, Keychain for tokens, Tracks/Waypoints/Hazards editors, conflict resolution UI, and notarized distribution.
