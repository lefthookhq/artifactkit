# artifactkit

Self-hosted HTML artifacts for agents. An agent publishes one self-contained HTML page, gets a
versioned URL back, can update it in place, and can share it — and the page is served under a
policy strict enough that "an agent wrote this HTML" is not a security incident.

Left Hook runs this shape in production for its staff. `artifactkit` is the same idea, rebuilt as a
hexagonal core you can extend: swap the store, the signer, the event sink, or the comment backend
without touching the domain.

```
npm install
npm test          # 47 tests, including a conformance suite every adapter must pass
npm run demo      # http://localhost:8788 — publish, share, serve, no cloud account
```

## What it guarantees

- **The artifact cannot talk to the network.** It is served with
  `Content-Security-Policy: … connect-src 'none'; sandbox allow-scripts …` and an opaque origin, so
  no fetch, no WebSocket, no cookies, no storage of a real origin. The validator refuses a page that
  would need any of it, and says why in words an agent can act on.
- **A page is one file.** CSS, JS, images, everything inline; libraries only from an allowlist of
  CDNs. Under 512 KB by default.
- **Versions are append-only.** Every update is a new version, and an update carries the version it
  was based on. A stale write is refused with the current version — never a silent overwrite.
- **A share link is a capability, not a login.** 43 random characters, revocable, rotatable, and it
  serves the current version without cookies.
- **Staff views are short-lived.** An HMAC view token scoped to one artifact id, valid for minutes.

## Layout

```
src/
  domain/          pure: no I/O, no framework, no imports from anywhere else in src/
    artifact/      the Artifact aggregate: versions, ownership, the update guard
    anchor/        how a comment finds its block again after a re-publish
    comment/       the CommentThread aggregate
    policy/        page contract + CSP, built from the same limits
  ports/           the interfaces the core needs (and StoreCapabilities)
  application/     use cases: publish, update, get, list, share, unshare, delete, serve, comments
  adapters/        implementations: memory, fs, node runtime (clock, ids, HMAC, lock)
  http/            driving adapter: a framework-free fetch handler
tests/             domain, policy, anchor, comments, http + a store conformance suite
docs/              architecture, ADRs
```

Dependencies point inward. `domain/` imports nothing but itself; `application/` imports `domain/`
and `ports/`; only `adapters/` and `http/` know that a filesystem or `node:crypto` exists. If you
can see an `import` crossing that boundary the other way, it is a bug.

## Ports

| Port | What the core needs | Reference implementations |
|---|---|---|
| `ArtifactStore` | metadata + share index, with capabilities | memory, fs |
| `BodyStore` | version bodies, keyed `<id>/<version>` | memory, fs |
| `CommentStore` | threads and comments | memory, fs |
| `Clock`, `IdSource` | time and ids, injectable | node runtime |
| `TokenSigner` | sign/verify a view token | HMAC (swap for KMS) |
| `EventSink` | `artifact.published` / `updated` / `shared` / `unshared` | console, collecting (tests) |
| `Lock` | optional per-key serialisation | in-process |

### Behavioural differences are declared

Backends are not equivalent, so each `ArtifactStore` states what it can promise:

```ts
export interface StoreCapabilities {
  readonly atomicConditionalWrite: boolean;  // can it refuse a stale write atomically?
  readonly consistentListings: boolean;      // is list() immediately consistent?
  readonly transactionalBodies: boolean;     // are bodies all-or-nothing with metadata?
}
```

The reference fs adapter answers `false` to the first, so `updateArtifact` serialises through the
`Lock` port while the memory adapter relies on compare-and-set. Both pass the same conformance
suite; both are honest about what changes. See `docs/adr/0002-store-capabilities.md`.

## Adding an adapter

1. Implement the ports. Declare capabilities truthfully.
2. Copy `tests/conformance.test.ts`'s parameter list and add yours. If it fails, the adapter is not
   finished — do not add an exclusion.
3. If your backend cannot do compare-and-set, either provide `Lock` (single instance) or document
   the last-writer-wins window in your adapter's docstring. Silence here is how data gets lost.

An adapter is ~100 lines. The Postgres one is the next thing on the list; the schema is in
`docs/architecture.md`.

## Status

Working: domain, policies, use cases, memory + fs adapters, HTTP serving, comment threads with
anchor binding and drift resolution.

Not yet: MCP tool surface (`artifact_publish` and friends), the React viewer chrome, a Postgres
adapter, Realtime fan-out, notifications. Those are the next four commits, in that order.

MIT.
