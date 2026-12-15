# ADR 0003 — Artifact state, activity, and event-driven subscribers

**Status:** accepted and implemented — A (state), B (activity cursor), C (webhook delivery, in-process
and Svix) and D (comment events) · **Date:** 2026-11-27

## Context

Two related asks, both about giving an artifact something to talk to after it is published:

1. **State.** Anthropic's artifacts get `window.storage` — `get` / `set` / `delete` / `list(prefix)`,
   personal by default and `shared: true` for everyone who can see the artifact, ~20 MB per artifact,
   text only, last-write-wins, and only after the artifact is published. Browser storage
   (`localStorage`, `sessionStorage`, `indexedDB`) is blocked in their sandbox; `fetch` is
   allow-listed to their own API only. Notably there is **no push API**: a live artifact polls
   (`setInterval` + `get`) if it wants to notice someone else's write.
2. **Events.** A way to subscribe to what happens to artifacts — CRUD, filtered CRUD, a single
   artifact's activity (state changes, comments), and related surfaces — as webhooks, not as polling
   from inside a page.

The original internal deployment has neither. A page is served with
`Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline' …` and
`connect-src 'none'`, from an opaque origin, with no network of any kind; it cannot even reach its
own host. Comments live in the trusted viewer chrome and reach the server by `postMessage` through
that chrome, never from inside the artifact (ADR-less, but see `docs/architecture.md`). That was the
right call for untrusted HTML and it is still the right default — but it is also the reason nothing
stateful can ship inside an artifact.

## Decision (proposed)

### A. State: a `Storage` port, served through the chrome

Artifacts stay network-less. The chrome owns the connection, exactly as it already does for
comments. A page asks `window.artifactkit.storage` (injected bridge, no script tag needed):

```js
await artifactkit.storage.set('quiz:state', JSON.stringify(s), { shared: false });
const row = await artifactkit.storage.get('quiz:state');       // { value, rev, updatedAt } | null
await artifactkit.storage.delete('quiz:state');
const keys = await artifactkit.storage.list('quiz:');          // [{ key, bytes, updatedAt }]
```

- **Transport:** `postMessage` to `window.parent` with a request id and a per-request nonce, answered
  by the chrome, which holds the session token. The page never learns a URL or a credential. The
  bridge refuses to run unless `event.source === window.parent` and the nonce matches — the same
  discipline the comment bridge uses.
- **Where it lands:** a `Storage` port in the kit → `memory` (tests), `kv` (Cloudflare), `postgres`
  (the host application's database). One row per `(artifactId, scope, key)`: `value text`, `bytes int`, `rev int`,
  `updated_at`. `scope` is `personal:<principal>` or `shared`.
- **Semantics:** last-write-wins by default (that is what `window.storage` does); an optional
  `If-Match: rev` gives compare-and-set for anything that needs it. Quotas: 20 MB per artifact, 256
  KB per value, text only, 1 KB keys. Enforced server-side, refused with a typed error the bridge
  relays.
- **Reading it server-side:** the kit's REST surface gains `GET/PUT/DELETE
  /api/v1/artifacts/{id}/state/{key}` so an MCP tool or a cron job can read and write the same rows
  a page can. That is what makes the state useful to agents and not only to the page.

### B. Activity: a cursor, not a websocket

Every mutation writes an **outbox row** in the same transaction as the change
(`artifact_events`): `(seq bigserial, artifact_id, owner_id, kind, payload jsonb, created_at)`.
`seq` is the cursor.

- `GET /api/v1/artifacts/{id}/events?after=<seq>` — long-poll, up to 25s, returns events with
  `seq > after`, or `204` on timeout. A page (or a session shelling in) polls the chrome, which polls
  this. No websocket, no per-connection state, works through every proxy we have.
- Server-Sent Events is the natural upgrade at `GET …/events/stream`; it is a transport change only,
  because the cursor is the contract.

### C. Events: webhooks with filters, at-least-once

A subscription is `{ id, url, secret, kinds[], artifactIds[], ownerId?, active }`. Matching outbox
rows are delivered as JSON with an HMAC signature.

```
POST https://subscriber.example/hooks/artifacts
X-ArtifactKit-Event: artifact.updated
X-ArtifactKit-Delivery: evt_01J…
X-ArtifactKit-Seq: 8127
X-ArtifactKit-Signature: sha256=… (hex HMAC of `${timestamp}.${body}`, secret per subscription)
```

Event catalogue (v1):

| kind | fires when |
|---|---|
| `artifact.created` / `artifact.updated` / `artifact.deleted` | meta CRUD (not bodies) |
| `artifact.version.published` | a body row was attached and referenced by the meta |
| `artifact.share.created` / `artifact.share.revoked` | the public link changed |
| `artifact.state.changed` | a `Storage` key was written (payload: key, scope, bytes, rev — never the value) |
| `artifact.viewed` | a staff or share view was served (sampled, no IP, no UA) |
| `comment.thread.created` / `comment.thread.resolved` / `comment.created` / `comment.deleted` | the comment surface |

Delivery rules, because this is the part that goes wrong:

- **at-least-once**, ordered per artifact by `seq`; a retry re-uses the delivery id so a consumer can
  dedupe.
- 5s timeout, 6 attempts with exponential backoff (10s → 1h), then dead-letter with a
  `subscription.failing` event to the owner. A subscription that fails 100 consecutive deliveries is
  disabled and says so in the UI.
- **Never ship a body in a payload.** A webhook says a version was published and gives the id and
  byte count; the consumer fetches the body if it wants it. That keeps payloads small and stops an
  artifact's HTML from being sprayed at a URL someone typed into a form.
- **SSRF:** resolve and refuse private, loopback and link-local targets, and refuse redirects to
  them; allowlist nothing by default.
- Signing secret is per subscription, shown once, rotatable.

### D. Ordering of the work

1. `Storage` port + memory/kv adapters + bridge + REST surface (smallest useful slice: a graph that
   remembers its zoom level).
2. Outbox table + `GET …/events?after=` (this is the "session shells in and tracks interactions"
   primitive, and needs no subscriber at all).
3. Webhook subscriptions + delivery worker + signature verification + dead letters.
4. Comment events (once comments are on the shared tables).

## Alternatives considered

- **Give artifacts network access and let them call the API directly.** Rejected: it re-opens
  exfiltration and CSRF on a document that a model wrote, and it would mean handing a credential to
  untrusted HTML. The bridge keeps one connection in trusted code.
- **Websockets for activity.** Rejected for v1: cursor polling survives proxies, serverless and
  sleep. SSE is the upgrade path, and it uses the same cursor.
- **Store state in a blob store only.** Rejected: anything that needs a comment/thread join, a quota check
  or a scan by artifact wants a table. A blob store stays valid as a `Storage` adapter for small
  deployments.
- **Webhooks before the cursor.** Rejected: the cursor is a prerequisite (webhooks read the outbox),
  and it is independently useful.

## Amendment (2026-11-27): delivery is a port, not a feature

Webhook delivery is the part most likely to be thrown away, and there are now good hosted products
for it (Svix, Hookdeck, Convoy). So the kit should not own it: it should own the **contract** and ship
one reference implementation.

```
EventSink (exists)  →  Outbox (durable, per artifact seq)  →  Delivery port  →  adapter
                                                                ├─ in-process (reference)
                                                                └─ svix | hookdeck | convoy
```

`Delivery` is `{ enqueue(events), deliverPending(limit) }` — nothing about HTTP, signing or retries.
An in-process adapter does the homespun job (HMAC, backoff, dead letters, the rules below). A Svix
adapter maps a subscription to a Svix endpoint and lets them own retries, the signing scheme, the
replay UI and the delivery log; their signature header replaces `X-ArtifactKit-Signature`, and their
portal replaces the subscription page.

Two consequences worth writing down now:

- **The outbox is not optional**, even with a hosted sender: it is what makes "events that happened
  while the sender was down" recoverable, and it is the cursor for `GET …/events?after=` that pages
  and sessions use. Delivery is at-least-once either way.
- **The event catalogue and payload shape are the public contract**, not the transport. Ship the
  catalogue with stable names and stable fields; anyone who outgrows the reference adapter keeps
  their consumers.

## Consequences

- The artifact itself still cannot reach the network. Everything it does goes through the chrome,
  which means the threat model does not change: the chrome is trusted, the page is not.
- `window.storage` compatibility is close but not identical (we add `rev`, quotas differ), so a page
  written for Anthropic needs the bridge shim rather than nothing.
- An outbox is one more table and one more worker, and delivery bugs are notoriously quiet. The
  mitigation is the dead-letter plus the failing-subscription event, which makes a broken consumer
  visible to its owner instead of silently dropping.
