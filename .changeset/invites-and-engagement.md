---
'@artifactkitdev/core': minor
---

Invites and engagement (ADR 0009): record who was invited with a keyed digest of the mailed credential,
attribute reads to that invite from the credential itself, and receive a provider's opened/clicked events
through a verified `EngagementSource` rather than a bespoke webhook handler.

- `InviteStore` port, with memory and Postgres implementations; `invites` on `Deps`.
- `POST /api/artifacts/{id}/invites` invites one person with an optional note (24h default TTL, grant
  checked first), `GET` lists who was invited and what happened.
- `POST /api/inbound/engagement/{provider}` accepts a signed provider callback before authentication.
- `createBrewWebhookClient` (register/list/remove the endpoint) and `createBrewEngagementSource` (verify
  HMAC-SHA256 over the raw body, normalise `email.opened` / `email.clicked`) in
  `@artifactkitdev/core/adapters/message`.
- The reference HTTP host records a read on every `GET /v/` when `deps.invites` is present, best-effort.
