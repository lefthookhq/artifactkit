---
"@artifactkitdev/core": minor
---

A message port with a Brew adapter, and the access surface a host needs to share privately.

**`MessageSender`** — one method, two outcomes. The caller names a transaction the provider already
knows (template id, automation trigger id, named flow) and passes data; it never builds HTML. `skipped`
covers no credential, no published flow or a host that suppressed the address; everything else throws,
because a failure that looks like a send is the bug this port exists to prevent. Adapters:
`adapters/message/brew` (trigger fire, 422 NO_PUBLISHED_AUTOMATION → skipped), `adapters/message/http`
(a host's own notification endpoint, so the provider key stays in the service that owns it) and
`adapters/message/memory` (tests, including a scripted skip).

**Access settings over HTTP** — `GET`/`PUT /api/artifacts/{id}/access`. A link role above `viewer` on a
deployment without a principal directory is refused with the reason rather than downgraded silently.

**Single-use codes** — `VerificationCodeStore` (`adapters/memory/verification` ships) and
`POST /api/artifacts/{id}/access/codes`. Six digits from a CSPRNG, hashed at rest, single use, five
attempts, TTL owned by the store, one live code per (artifact, address), and the plaintext never
appears in an idempotency key. A code is only issued for an address that already has a grant, so the
route cannot be used to email strangers or to probe which artifacts exist.

**Access requests** — `AccessRequestStore` (`adapters/memory/access-requests` ships) plus
`GET /api/artifacts/{id}/access/requests`, `POST …/requests/approve` and `POST …/requests/deny`. Asking
records a row and notifies the owner; it never grants anything. Approval writes the grant through the
same `AccessSettings` document the API reads, so an approval cannot create a permission a later read
would not find. One live request per (artifact, address): a re-ask replaces the row.

Also lands ADR 0008: artifactkit as an app you install and an API you mount — four packages, one
process, the API merged into the host's unified API, privacy expressed as routing.
