# Project Tracker MCP server

An [MCP](https://modelcontextprotocol.io) server that exposes the tracker's
[v1 HTTP API](../docs/api.md) as tools, so an agent can read and edit projects,
tasks, risks, workstreams and milestones.

It is a **client of the tracker over HTTP** — it holds no data and needs no access
to `data/`. Run it anywhere that can reach a tracker instance.

## Install

```sh
cd mcp
npm install
```

This is the only part of the repo with dependencies. The tracker server itself
stays zero-dependency.

## Configure

| Var | Default | Notes |
|---|---|---|
| `TRACKER_URL` | `http://localhost:4173` | Origin or the `/api/v1` base; both work. |
| `TRACKER_TOKEN` | *(unset)* | Required if the tracker runs with `API_TOKEN` set. |
| `TRACKER_TIMEOUT_MS` | `15000` | Per-request timeout. |

### Claude Code

```sh
claude mcp add project-tracker \
  --env TRACKER_URL=https://projects.example.com \
  -- node /path/to/project-tracker/mcp/index.js
```

### Any client using a JSON config

```json
{
  "mcpServers": {
    "project-tracker": {
      "command": "node",
      "args": ["/path/to/project-tracker/mcp/index.js"],
      "env": {
        "TRACKER_URL": "https://projects.example.com",
        "TRACKER_TOKEN": "your-token-if-auth-is-on"
      }
    }
  }
}
```

Transport is **stdio**. On startup the server probes `GET /api/v1/meta` and logs
what it found to stderr, including a warning if the tracker wants a token and
`TRACKER_TOKEN` is unset. If the tracker is unreachable it still starts — an MCP
client usually launches this at its own startup, before the tracker may be up —
and each tool call then reports an actionable error.

## Tools

27 tools. Reads are annotated `readOnlyHint`; deletes are annotated
`destructiveHint` so clients can prompt before running them.

### Projects

| Tool | Purpose |
|---|---|
| `get_overview` | Totals plus what needs attention across every project, in one call. **Start here** for "what should I work on". |
| `list_projects` | Every project with stats. Use to get a slug. |
| `get_project` | One project's summary. |
| `get_project_state` | Whole project in one call, plus an `etag`. |
| `create_project` | New project; `clone_from` copies structure. |
| `update_project` | Rename, recolour, archive. |
| `delete_project` | Permanent. Destructive. |
| `export_project` | Markdown or CSV rendering. |

### Tasks

`list_tasks` (filter by `status`, `priority`, `workstream`, `milestone`, `owner`,
`tag`, free-text `q`, with `limit`/`offset`), `get_task`, `create_task`,
`update_task`, `delete_task`, `list_tags`.

### Risks, workstreams, milestones

`list_risks` / `create_risk` / `update_risk` / `delete_risk`, and the same four
for `workstream` and `milestone`.

### Tags

Tags are a **closed vocabulary** — a task may carry at most 4, and each must
already be registered globally or in the project.

| Tool | Purpose |
|---|---|
| `list_tags` | With a slug, the vocabulary that project may use. Without one, the global vocabulary with usage across all projects. |
| `create_tag` | Register a new tag, global or project-scoped. |
| `update_tag` | Rename (cascades to tasks), merge into an existing tag, promote to global, demote to a project, or set a description. |
| `delete_tag` | Remove one. Refused while any task carries it. |

`update_tag` is the important one: a tag in use **cannot be deleted**, so
renaming is the only way to fix a typo, and renaming onto an existing name is
how you collapse near-duplicates.

## Resources

Each project is also exposed as a resource at `tracker://{slug}/TRACKER.md`,
serving the Markdown rendering. Useful for clients that prefer attaching context
over calling a tool.

## Conventions

- Tool arguments are **snake_case** (`task_id`, `cancelled_reason`, `if_match`)
  and are mapped to the API's camelCase internally.
- `update_*` tools are **partial** — send only the fields that change.
- Ids (`T1`, `R2`, `WS3`, `M4`) are per-project and assigned by the server. Never
  invent one; get it from a list or create call.
- A task's `workstream`/`milestone` must already exist in that project. Create it
  first, or pass `""` for none.
- Setting a task's status to `cancelled` requires `cancelled_reason`.

### Avoiding lost edits

Every write is serialized server-side, so concurrent calls can't interleave and
lose each other. That does not stop a *stale overwrite*: if you read a task,
something else changes it, and you then write, your version wins.

To detect that, pass the `etag` from `get_project_state` as `if_match` on the
write. If the project changed in between, the call fails with
`precondition_failed` and the error text tells you to re-read and retry.

## Errors

Failures come back as tool errors (`isError: true`) rather than protocol faults,
so the session survives and the model can correct itself. Validation failures
list the offending fields:

```
validation_failed: request body failed validation
Invalid fields:
  - milestone: no such milestone in this project: M999
```

Other cases carry a remediation hint: `precondition_failed` says to re-read,
`still_referenced` says to reassign the referencing tasks first, `network_error`
names `TRACKER_URL`, and a 401/403 names `TRACKER_TOKEN`.

## Tests

```sh
npm test
```

Spawns a real tracker on a scratch directory and drives this server over a real
stdio session — no mocks. Covers the tool surface and annotations, CRUD
round-trips, snake_case mapping, validation/not-found/conflict/precondition error
text, resources, bearer-token forwarding, and the unreachable-tracker path.

## Layout

```
index.js    tool + resource registration, stdio wiring
client.js   HTTP client and error mapping (TrackerApiError)
test/       integration tests
```

`client.js` is deliberately separate so the error mapping can be tested without a
protocol session.

> Transport note: stdout carries the JSON-RPC stream, so **nothing** may be
> printed there. All diagnostics use `console.error`. A stray `console.log` in
> this server would corrupt every session.
