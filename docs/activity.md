# Activity

Every mutation is recorded with a **global, monotonically increasing `seq`**. Reading from a cursor is
how anything watches an artifact without a socket — a page that shows "3 new comments", a session
shelling in, or the webhook sender in ADR 0003.

```
GET /api/artifacts/{id}/events?after=812&limit=100&wait=25
→ { "events": [ { "seq": 813, "artifactId": "art_…", "event": { … }, "at": "…" } ], "cursor": 813 }
```

- `after` — the last seq you have seen. Omitted or malformed reads from the beginning rather than
  guessing; that is the honest answer to "everything since a thing I cannot parse".
- `limit` — 100 by default, 500 maximum.
- `wait` — seconds to hold the request open (max 25). The server polls its own log every second and
  answers the moment something exists. With nothing to report it returns `{ events: [], cursor }`
  after the budget, so a client loop is `wait=25` and re-request with the cursor.

`seq` is global, not per artifact: one cursor can follow several artifacts in order, and a gap in a
single artifact's numbers is normal.

## What is recorded

| event | when |
|---|---|
| `artifact.published` / `artifact.updated` | a version was added. `artifact.updated` also reports a title or description change, which adds no version: the event then carries the unchanged `version` |
| `artifact.shared` / `artifact.unshared` | the public link changed |
| `artifact.visibility_changed` | the owner changed who may see it beyond themselves — `{ visibility }`, `private` or `team` |
| `artifact.viewed` | a page was served — `{ version, channel }`, one per GET; HEAD is not a view |
| `artifact.state.changed` | a state key was written — `{ scope, key, bytes }`, **never the value** |
| `artifact.data.changed` | a `db` document was written or deleted — `{ path, version, deleted? }`, never the value (`version` is 0 on delete) |
| `comment.thread.created` / `comment.thread.resolved` / `comment.created` | threads and replies; `via: "agent"` when the comment declares an agent origin (ADR 0010) |
| `comment.suggestion.accepted` / `.rejected` / `.stale` | a [suggested edit](comments.md#suggested-edits) was decided, or stopped matching the page: `{ threadId, suggestionId, version?, by }`, **never the edits or the reason**. Only when suggestions are on |

A proposed suggestion is an ordinary `comment.thread.created` or `comment.created` with `kind: "suggestion"` and its
`suggestionId`. Accepting one also records `artifact.updated` with `via: "suggestion"`, `suggestionId` and `acceptedBy`,
and resolves the thread with `via: "suggestion"`. Withdrawal and expiry record nothing.

The payload is the domain event plus `seq`, `artifactId` and `at`. Nothing that could be large or
sensitive (an HTML body, a state value) is ever in it: the event says what changed, and a consumer
fetches the thing if it needs it.

## Adapters

| adapter | ordering | notes |
|---|---|---|
| memory | exact | reference implementation, gap-free |
| filesystem | exact, single process | append-only JSONL per artifact + a counter file |
| Postgres | exact, concurrent-safe | a transaction-scoped lock orders batches before allocating sequence numbers |
| Supabase (schema v3) | serialized appends | the mutation and its events commit in one RPC |

The stock REST and MCP handlers use the adapter's activity log by default. A custom host can import `createEventService` from `@artifactkitdev/core` to wire its own reader and telemetry sink. On Supabase, use the same `adapter.events` instance for the reader and the sink so the service recognizes events already committed with the write.

The Supabase cursor works across serverless instances. Apply the updated adapter migration before releasing a host that depends on cross-viewer updates. Older schemas continue to serve existing artifacts and advertise that live updates are unavailable. The filesystem counter is intended for a single process.

## Telemetry is a side channel, not the record

`createEventService` writes the log first, then fans out to an optional downstream sink (PostHog, OTel).
A downstream failure is caught and reported through `onDownstreamError`, never propagated: a dashboard
having a bad afternoon must not fail somebody's publish. A **log** failure does reject — that one lost
data.

## Webhook delivery

Webhook subscriptions, signed delivery and retries are implemented. Wire the event log and
webhook service into your host and explicitly run the delivery drain; a configured event log
alone does not deliver notifications. See [Webhooks](webhooks.md) for the sender port,
signature verification, retries and receiver deduplication.

## Not yet

- Server-Sent Events. The cursor is the contract; SSE is only a transport for it.
