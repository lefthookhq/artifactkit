# ADR 0004 — An optional email-capture gate in front of share links

**Status:** accepted and implemented · **Date:** 2026-12-01

## Context

A share link (`/s/<token>`) is the one URL an author can put behind a "download the deck" button,
a newsletter, or a conference QR code. That makes it the natural place for a lead magnet: the reader
trades an address for the artifact. artifactkit has no identity of its own for readers — a share link
is anonymous and public — so there is nowhere for that trade to happen today.

The obvious moves are all wrong for this codebase in different ways:

- put the gate in a separate proxy in front of the whole deployment, and every artifact inherits it,
  including staff views and the API;
- bake the gate into each artifact page, which means every author has to write the form (and the
  page contract has to grow a network permission it deliberately does not have);
- no gate, and share links stay a dead end for anyone running a business on top of artifacts.

This ADR records the fourth option: a gate that lives in the **share route only**, off by default,
and that owns a page of its own rather than touching the artifact's document.

## Decision

### The gate is a layer in the share route, opt-in per deployment

`createArtifactHandler({ gate: { enabled: true, leads } })`. With no `gate` key, behaviour is byte for
byte what it was: share links serve the artifact, staff views serve the artifact, nothing new exists.
`/v/<id>` is **never** gated — it is the author's own view, it already requires a signed staff token,
and blocking it would break the person paying for the artifact.

Enablement is per deployment, not per artifact. Per-artifact opt-in needs a field on the aggregate,
a version of it in every store adapter, and a UI to set it; that is a bigger change than the feature,
and a deployment that turns the gate on has usually turned it on for everything it shares publicly.
When someone needs "gated for the pricing one, open for the README", the answer is a second
deployment — which is already the cost model the kit is built around.

### The gate page is ours, not the artifact's

`GET /s/<token>` with no valid pass answers `200` with a standalone HTML document: inline CSS, system
fonts, the house palette (paper `#FAF9F5`, ink `#141413`, one orange `#FF5E00` element), a single
`<input type="email">`, an explicit consent sentence, and a normal `<form method="post">`. No script,
no fetch, no external asset. It is served with its own CSP —

```
default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'
```

— and **no `sandbox` directive**, because unlike an artifact this document is written by us and runs
on our origin. The artifact's HTML is not in the response at any point before a valid pass: the gate
path never calls the body store.

The artifact page contract (`validatePage`, `artifactCsp`) is untouched. The gate is not an artifact:
it does not go through the validator, it is not versioned, and it cannot be published by an agent.

### The pass is a signed cookie scoped to one artifact

```
Set-Cookie: __Host-akg=g1.<artifactId>.<exp>.<sig>; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000
```

- `sig` is `runtime.signer.sign()` over `g1.<artifactId>.<exp>` — the same `TokenSigner` the staff
  view token uses, with the same "signature is the last dot-segment" parsing. No second crypto path,
  no new secret, no second key-rotation story.
- `__Host-` forces `Secure`, `Path=/` and forbids `Domain`, so a subdomain cannot set or shadow it.
- `HttpOnly` because no script needs it; `SameSite=Lax` because the pass must survive a top-level
  click from an email client into the share link, and nothing here is a cross-site write.
- **TTL: 30 days.** A pass is not a session. It grants exactly what the share token already grants —
  one artifact's public HTML — so its value to an attacker is the same as forwarding the link, and
  the real kill switch is revoking the share link (which 404s the artifact regardless of any pass).
  Thirty days is long enough that a reader following up on a deck next month is not asked again, and
  short enough that a pass scraped from a shared laptop is not a permanent credential. It is
  configurable (`gate.passTtlSeconds`); shorter if the artifact is time-sensitive, longer is
  defensible and not much riskier.
- When the gate is on, the artifact response drops the share path's `private, max-age=60` for
  `private, no-store` and gains `Vary: Cookie`. A gated artifact must not be replayable from a
  browser cache after the pass expires, and a shared cache must never serve gated HTML to a reader
  who has not opted in.

### `POST /s/<token>` is the whole write path

Validate → rate limit → store the lead → emit analytics → mint the pass → `303` back to `/s/<token>`.
The redirect matters: a refresh after submitting must not re-post, and the browser now holds the
cookie so the follow-up `GET` serves the artifact.

Email validation is deliberately simple and stated in one place: trim, 254 characters maximum, no
whitespace or control characters anywhere, exactly one `@`, a non-empty local part of at most 64
characters, and a domain with at least one dot. Newlines are refused first and by name because a
newline in a form field is the beginning of header injection in whatever mailer the operator wires
up later. There is no MX lookup and no regex cathedral: a well-formed string is the contract, and an
address that bounces is the operator's mailer's problem, not the gate's.

A hidden `website` field (visually hidden, `tabindex="-1"`, `autocomplete="off"`) is the honeypot. A
submission that fills it is refused with the gate page re-served and nothing stored. No JS is
involved, so a reader with scripting off is indistinguishable from one with it on.

### The lead store is a port; the analytics event is the lead list

`LeadStore` in `src/ports/index.ts`, beside the other stores, with `record`, `list`, `count`,
`prune` and a capability descriptor (`dedupesEmail`, `consistentListings`) declared the same way
`ArtifactStore` declares its four. Memory and filesystem adapters ship here; a Postgres or CRM
adapter replaces them without the gate knowing.

`record` returns `false` when the same address is already on the list for that artifact. That is the
honest behaviour for a lead magnet — a second visit is not a second lead — and it means the stored
count and the emitted event count agree.

**Retention: 400 days, then `prune`.** Thirteen months so a lead list can be compared year over year
across a renewal cycle, and no longer, because the local store is a convenience copy, not the system
of record. The `artifact.lead.captured` event is the durable lead list (that is the point of the
feature); the row here exists so a deployment without a warehouse can still send the wrong thing to
the right people. `prune(capturedBeforeISO)` returns how many rows it removed and is called by the
operator's cron — see `docs/gate.md`. Nothing deletes on a timer by itself, because "we quietly
dropped last quarter's leads" is a worse failure than "we kept them three extra months".

### Analytics: one event, and it is the only thing that leaves the server with an address

```json
{ "event": "artifact.lead.captured",
  "distinct_id": "<the address>",
  "properties": { "artifact_id": "art_…", "version": 3 } }
```

Emitted through a narrow `AnalyticsSink` port whose shape is exactly what `posthogTelemetry` and
`otelTelemetry` already implement, so `gate: { analytics: posthogTelemetry({ apiKey }) }` type-checks
with no adapter import and no new dependency. The event name is the literal
`artifact.lead.captured`; the address is the `distinct_id`, which is what makes a PostHog person
profile and a cohort.

**The event is published to the analytics sink only — not to the durable event log.** That is the
one place this feature deliberately diverges from the rest of the kit, and the reason is the
contract: `GET /api/artifacts/{id}/events` returns log records as JSON, and webhook subscribers are
third-party URLs. An address in the log is an address in an API response and in someone else's
database the moment a subscriber picks that kind. So `artifact.lead.captured` exists in `EVENT_KINDS`
(the name is public, and a deployment that mirrors it into the log can subscribe to it), while the
reference gate emits it on the analytics channel only. If a deployment wants leads delivered to a
CRM by webhook, that is a `LeadStore` adapter pointed at the CRM, not an event with a customer's
address in it.

### Abuse model

| Attack | Mitigation |
|---|---|
| A script posts addresses at `/s/<token>` | two in-process fixed windows: 5 attempts per 10 minutes per (artifact, address), 50 per hour per artifact. `429` with `Retry-After` and the gate page re-served. Conservative and bounded, not clever. |
| A script enumerates share tokens | tokens are 43 characters of base36 randomness; a miss is a plain `404` and costs an artifact `get`, nothing more |
| Address harvesting from the gate itself | the gate stores nothing it is not given; the page names no other reader and shows no count |
| Form-field injection into a future mailer | newlines, control characters and multiple `@` refused before anything is stored |
| Honeypot | hidden `website` field; filling it stores nothing |
| Flooding the analytics sink | one event per accepted lead, and a capture failure is swallowed: analytics never fails a reader's request |

The limiter is an interface (`RateLimiter`) with an in-process default. It is **not** distributed and
does not pretend to be: on a multi-instance deployment each instance has its own budget, so the
effective limit is `instances × limit`. That is a deliberate cap on complexity — the thing this
protects against is a bored script, not a botnet, and a botnet that wants the artifact can just read
the share link's `og:` tags. A deployment that needs a real limiter passes one backed by KV or Redis
and the handler calls it exactly as it calls this one.

### Privacy model

**Stored, locally:** the address as typed (trimmed), the artifact id, the artifact version at capture
time, and an ISO timestamp. Nothing else — no IP, no user agent, no referrer, no cookie id, no
reading history.

**Sent off the server:** the address, once, as the `distinct_id` of `artifact.lead.captured`, to the
operator's configured analytics host. That is the whole list of outbound addresses. The address is
never placed in a URL, never put in the durable event log, never returned by any API response, and
never logged (the gate's error paths log a reason, never a value).

**Told to the reader:** the consent line sits directly above the button and names the purpose and the
artifact. Default text: *"We'll use your email to follow up about this artifact. Nothing else, and no
list-sharing."* It is configurable (`gate.consent`) because the operator's legal obligation is theirs,
but it is always shown, always adjacent to the field, and there is no "by continuing you agree" hiding
in a footer.

**Deleted:** `prune` at 400 days; deleting the artifact does not currently cascade to leads (the list
outlives the page), which is intentional — an address is about a person, not a page — and is the one
place an operator has to act deliberately.

**Basis:** explicit, specific, opt-in consent on a page whose only purpose is the exchange. The gate
does not pre-check anything and does not gate on "accept cookies" theatre.

### Failure modes

| Situation | What happens |
|---|---|
| **No-JS reader** | works. The form is a plain `POST`, the redirect is a `303`, the cookie is `HttpOnly` and set by the server. No script is shipped at all. |
| **Bots** | see the abuse table: honeypot, two rate windows, no enumeration surface. A bot that gets through is one lead row and one event; the cost is a real address, which the operator can prune. |
| **Expired pass** | the gate page is served again, with no error and no "your session expired" scare — the reader fills it in once more. Because the pass is stateless there is nothing to reconcile. |
| **Tampered pass** | signature check fails → treated as absent → gate page. No error surfaced, no distinction from "never had one" (an oracle teaches nothing). |
| **Unsubscribed lead** | the gate has no mailer and no unsubscribe list. A reader who asks to be forgotten is handled by deleting their row (`prune` with their address, or an operator's query) and by the analytics provider's deletion API. This is documented rather than automated because the gate must not become a mailing-list manager. |
| **Lead store down** | the `POST` fails with the existing `503` path. The pass is minted only after `record` resolves, so a reader never gets access in exchange for an address we failed to keep. |
| **Analytics down** | the capture throws, the error is swallowed, the lead is stored, the reader proceeds. The event is a copy, not the transaction. |
| **Share link revoked while a pass is live** | `resolveShare` misses → `404`, same as before. Revocation is the kill switch and does not need to know about passes. |

## Alternatives rejected

- **Gate as a separate proxy (Cloudflare Access, an edge worker, a serverless function).** It cannot see
  which artifact a token belongs to without duplicating the store, so it either gates everything
  (staff views, `/api/*`, the docs page) or needs the deployment's storage credentials — which is the
  whole application, moved outside the application. It also splits the "is this a lead" decision from
  the thing that knows the artifact.
- **Gate baked into each artifact page.** Every author would have to write the form, which means the
  page validator has to allow `form-action` and a network call it currently forbids on purpose, and
  the artifact — a document written by a model — becomes the thing that collects addresses. That
  trades the entire premise of the sandbox for a feature that belongs above it.
- **No gate (an external Typeform/ConvertKit link).** Works, and is the honest competitor. Rejected
  because the artifact then has two links to keep in sync, the reader leaves the branded page, and
  the operator cannot tell a capture from a view. The gate is one redirect, not one integration.
- **Gateway-wide basic auth.** Gates the API and the staff views too, and gives the operator no lead.
- **A session table instead of a signed pass.** More state, more failure modes (a lost row logs a
  reader out mid-read), and the same information as a cookie we can already sign. The pass carries no
  personal data, so there is nothing a table would protect.
- **Emitting the lead as an `ArtifactEvent` in the durable log.** Rejected on the privacy model: the
  log is readable over HTTP and drained to subscriber URLs.

## Consequences

- One more port and two more adapters; the gate adds no configuration to the artifact itself.
- A deployment that enables the gate must also configure analytics, or leads exist only as rows in
  the local store with a 400-day clock — which works, and is the documented small-deployment path.
- The gate is unavailable over plain `http` in browsers that honour `__Host-` and `Secure`; the demo
  server runs on `http://localhost`, where Chrome and Safari treat the origin as trustworthy and the
  cookie is accepted, but a real deployment must be https, which the artifacts host already is.
- `EVENT_KINDS` gains a name that the reference gate does not push into the log. That is a deliberate
  asymmetry with the "only kinds something emits" rule, and the ADR is where it is written down.
