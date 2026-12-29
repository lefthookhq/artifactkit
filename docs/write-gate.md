# Pausing writes: the write gate

A host that needs to refuse changes for a while (maintenance, a storage migration) while keeping viewing, listing
and reading available passes a `WriteGate` in `Deps`. With no gate, nothing is checked and behaviour is unchanged.

```ts
import { unavailable, type WriteGate } from '@artifactkitdev/core';

const writeGate: WriteGate = {
  // Evaluated on every mutating call, so a flag can flip without a restart.
  check: async ({ op, principal }) =>
    (await isPaused())
      ? { open: false, message: 'Changes are temporarily paused. Viewing remains available.', retryAfterSeconds: 120 }
      : { open: true },
};

const deps = { ...rest, writeGate /*, gateComments: true */ };
```

`check` receives `{ op, principal? }`. `op` is one of `publish`, `update`, `delete`, `restore`, `share`, `unshare`,
`visibility`, `upload_mint`, `upload_redeem`, `state_write`, `data_write`, `asset_write`, `webhook_write`, `access_write`, `invite`,
`embed_write` or `comment_write`, so a host can pause only some of them. `principal` is the authenticated caller's id
and is absent for `upload_redeem`, where the ticket is the credential.

Anything other than exactly `{ open: true }` counts as closed (a malformed answer fails closed, with a default
message). A gate may also throw `unavailable(message, { retryAfterSeconds })` itself. Any other thrown error is a
500 and the write does not happen.

## What is gated

| Surface | Gated | Never gated |
|---|---|---|
| MCP tools | `artifact_publish`, `artifact_update`, `artifact_upload_url`, `artifact_share`, `artifact_unshare`, `artifact_visibility`, `artifact_delete`, `artifact_restore`, `artifact_state_set`, `artifact_data` with `set`/`update`/`str_replace`/`delete`/`batch`, `webhook_subscribe`, `webhook_delete` | `artifact_get`, `artifact_list`, `artifact_search`, `artifact_review`, `artifact_events`, `artifact_comments`, `artifact_state_get`, `artifact_state_list`, `artifact_data` with `get`/`list`/`query`, `webhook_list`, usage and upgrade |
| REST (`createApiHandler`) | every `POST`/`PUT`/`PATCH`/`DELETE` route: publish, update, delete, share, unshare, upload mint, state, access settings and codes, access requests, invites, embeds, webhooks (including `drain`) | every `GET`/`HEAD`, serving, an unknown or mistyped path (stays 404; only the exact implemented route and method pairs are writes), and the inbound engagement callback, which only records facts |
| Capability and data routes | `db` `set`/`update`/`delete`/`acquire`, `storage` `set`/`delete`, `artifact.publish`, `assets` `upload`/`delete`, and the `/data` `PUT`/`PATCH`/`DELETE`/batch routes | reads and queries, `user`, `permissions`, `room`, `sample`, `mcp` |
| Upload redemption | `PUT /api/artifacts/{id}/upload/{ticket}` | |

**Comments** (`artifact_comment_add`, `_reply`, `_resolve`, the REST comment routes and the page's `comments`
capability) are gated only when the host also passes `gateComments: true`. By default they stay open, because a
comment never touches an artifact's bytes. Reading comments is never gated.

**Suggestions** follow the same split. Accepting one creates a version, so it is always gated, as `update`. Proposing,
rejecting and withdrawing are comment writes, gated only with `gateComments: true`. An MCP `artifact_update` stays gated
even when it would only have made a suggestion.

## Order of checks

1. **Authentication, then the gate.** The gate runs after the caller is known and before any argument is read, any
   artifact is looked up or anything is written. An unauthenticated caller gets the same 401/403 as ever and cannot
   tell whether writes are paused. An authenticated caller gets `unavailable` ahead of validation errors, so a paused
   write is never reported as a bad request or a missing artifact.
2. **Capability and data routes** resolve the viewer (and, for a capability call, check it is available to them, that
   the caller is signed in, and for comments or assets that they may write) first, so a visitor the page would refuse anyway learns nothing about the pause.
3. **Upload redemption** has no authentication, so its order is: ticket shape, signature, expiry and scope (a forged,
   expired or foreign ticket gets 403 and never reaches the gate); declared size against the cap (413); **the gate**;
   then the ledger `take`. A paused upload is answered 503 and the ticket is **not spent**: the same URL works once
   writes resume, until it expires.

## The error

`unavailable` is a new `DomainErrorCode` and `unavailable(message, detail?)` a new helper.

- **REST:** HTTP 503, body `{ "error": "unavailable", "message": "...", "retryAfterSeconds": 120 }`, and
  `Retry-After: 120`. The header is the gate's `retryAfterSeconds` rounded up to whole seconds; without a usable value
  it is `30`.
- **MCP tools:** `isError: true` with the JSON text `{ "error": "unavailable", "message": "...", "retryAfterSeconds": 120 }`.
  `retryAfterSeconds` is present only when the gate gave one.

Hosts that switch on `DomainErrorCode` exhaustively need an `unavailable` case when they upgrade.
