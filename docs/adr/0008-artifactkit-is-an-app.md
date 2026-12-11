# ADR 0008 — Artifactkit is an app you install, and an API you mount

**Status:** proposed · **Date:** 2026-12-08 (revised after reading lefthook.com and seanspeaks.me)

## Context

Artifactkit today is a domain layer (`domain/`, `application/`, `ports/`, `http/`, `browser/`) with no
host, so both real deployments reimplement the same thing in their own shape.

- **lefthook.com.** Artifacts live inside `apps/internal-mcp` — a company-wide MCP server that also
  carries Frigg, client, automation, registry and auth tooling — with three storage adapters (Blobs,
  Postgres, admin-api). Rows live in the admin app's Postgres. The unified API is the admin app's
  unversioned `/api/*` families (`/api/v1/*` is only a 308 sunset shim pointing at them);
  `apps/api-gateway` is a separate read-only public edge at `api.lefthook.com` proxying `catalog` and
  `graph` only.
- **seanspeaks.me.** The same domain is Next routes under `app/api/artifacts/*` plus `src/artifacts/*`,
  with its own tables. Its unified API is the task manager: `app/api/tm/*`, each route going through
  `withAuth` into `createContainer(db, userId)`.

Neither installs; neither shares a schema. A newcomer has to choose which half to copy.

## Decision

### 1. One install, four packages, and a host seam

| package | what it is | who imports it |
| --- | --- | --- |
| `@artifactkitdev/core` | domain, application, ports, browser client — no framework | everyone |
| `@artifactkitdev/api` | framework-agnostic route handlers + published OpenAPI contract | the host's unified API |
| `@artifactkitdev/react` | UI adapter over `core/browser`: headless primitives, one default theme | the host's UI, or the reference app |
| `@artifactkitdev/app` | reference Next app wiring api + react + one storage adapter, for installs with no stack | standalone adopters |
| `artifactkit/email/*` | provider adapters for the message port | hosts that send |

The **data model ships with the package** — migrations included — because grants, versions and comments
are meaningless without it. An adopter with an existing schema does not adopt artifactkit's tables; they
write storage adapters that satisfy the ports and map onto their own columns. That seam is the point. The
reference app exists to prove the seam is real, not to be the only supported shape.

### 2. Where the API lives: the host's unified API, not a sidecar

`@artifactkitdev/api` exports route handlers, not a server. Mounting is the adopter's call:

- **lefthook.com** — mounted into the admin app's unified API (`/api/artifacts/*`, beside the existing
  families), backed by Prisma adapters matched to the lefthook schema.
- **seanspeaks.me** — mounted under `/api/tm/artifacts/*`, backed by adapters built in its
  `createContainer(db, userId)` seam.
- **standalone** — the reference app serves them itself.

Clients are symmetric: `@lefthook/api-client` (and the seanspeaks equivalent) generate from the same
OpenAPI document `@artifactkitdev/api` publishes, so host clients are not hand-written. Routes and
clients are both adapters; the contract is the only thing that cannot vary.

### 3. One host, one cookie, and privacy expressed as routing

- `/` — landing page. Adopter-reworded or the stock "we use artifactkit", with **Log in** top right.
- `/dash` — everything shared with you; create/manage for staff; cross-artifact management for
  admin/owner, driven by the existing levels `view < interact < admin < owner`.
- `/s/<token>`, `/v/<id>` — the artifact document.

The host sets one host-only session cookie. Artifact documents still cannot read it: bodies stay under
the CSP sandbox with an opaque origin (ADR 0002/0004). The cookie changes *routing*, not the document:

| request | cookie | grant | answer |
| --- | --- | --- | --- |
| private artifact | none | — | **404** with landing-page help: back to landing, Log in top right |
| private artifact | present | none | not-found is replaced by a **request-access** flow |
| private artifact | present | view/comment/… | render at the granted level |
| share token | any | link role | render per link role |

Signed-in pages carry "Always available" top right, linking back to `/dash`, so the round trip is
reversible from anywhere. A stranger gets the same answer for a private artifact and for one that does
not exist, so the 404 never confirms existence.

### 4. MCP is a route, and never a tenant of somebody else's MCP server

`/mcp` mounts in-process and imports the application layer directly — no HTTP hop — but keeps its own
auth (an OAuth resource at the app's own origin, own scopes, own rate limits). The distinction that
matters is auth surface, not transport. A company-wide MCP server must not carry artifact tools: that is
how `internal-mcp` ended up with nineteen artifact modules and an OAuth scope artifacts never needed. If
such a server wants the tools, it calls the unified API as a client.

### 5. UI is an adapter, and it is not forked

`@artifactkitdev/react` wraps `core/browser` (mount, comments, capabilities, providers): headless
primitives plus one default theme. An adopter themes and overrides components **in their own repo**; the
published package stays upgradable. A web-component build is a later adapter over the same client —
deliberately not now, because two chromes is two ways for them to drift.

### 6. Email is a port, and Left Hook already implements the right shape

The port is **trigger-first** — a named automation/template plus a payload and an idempotency key, not
hand-built HTML:

```ts
send({ transaction, to?, data, idempotencyKey }): Promise<'sent' | 'skipped'>
```

Implemented as `src/ports/message-sender.ts`, with `src/adapters/message/brew.ts` (trigger fire),
`adapters/message/http.ts` (a host's own notification endpoint) and `adapters/message/memory.ts`
(tests). `skipped` is a first-class outcome — no key, no published flow — and only a transport or
provider failure throws.

`packages/email/src/brew.ts` already does exactly this: `POST
/v1/automations/triggers/{triggerEventId}/fire` with `{ payload }` and a stable `Idempotency-Key`, brand
from `BREW_BRAND_ID`, key from `BREW_API_KEY`, fail-soft to `skipped` so a caller can fall back. Brew's
MCP confirms the vocabulary: `fire_trigger_event`, `check_trigger`, `get_trigger_contract`,
`list_domains`/`verify_domain`. Artifactkit does not add a second sender; it takes a `MessageSender` port
and the host passes its own.

Adapters: `artifactkit/email/brewnew`, `/resend`, `/sendgrid`, `/postmark`, and `/http` — the last points
the port at a host's own notification endpoint, which is the Sean-Stack topology (artifactkit calls
`POST <unified API>/email {transaction, to, data}`, and the unified API is the only holder of the key).

**Where the credential lives.** The provider key belongs to the sending service, not to an MCP proxy or
an agent connection. An agent connection to the provider's MCP server is for *account* work — brands,
domains, templates, trigger contracts — and carries an OAuth grant for whoever connected it. Mixing the
two makes a send depend on who connected an agent and on their brand access surviving a role change.

## Consequences

- An install is: `@artifactkitdev/api` mounted somewhere, `@artifactkitdev/react` in the host UI, the
  schema (or adapters onto theirs), one email adapter, optional principal adapter.
- Left Hook's migration is a subtraction: `internal-mcp` keeps its company tools and loses artifacts;
  artifact routes land in the admin unified API; `artifacts.lefthook.com` becomes the artifactkit host.
- seanspeaks gets the same shape in its task-manager API without adopting lefthook's schema.
- Rules out: a schema that secretly requires another app's tables; artifact tools that exist only inside
  one company's MCP server; forked UI; a second email sender inside artifactkit.

## Open questions

1. **Principals** — own them, or always delegate to a directory adapter? Short-term: delegate, own only
   artifact-scoped grants.
2. **Request access** — what the flow does (notify owner, record a pending request, both) and whether a
   pending request appears on `/dash`. It is the one new capability the cookie model needs. The pieces
   that exist: `PUT /api/artifacts/{id}/access` sets roles per email, and `POST
   /api/artifacts/{id}/access/codes` mints a single-use code for an address that already has one
   (`VerificationCodeStore`, memory adapter shipped). What is missing is the pending-request record and
   the owner notification.
3. **Blobs → Postgres** for an existing install without a re-publish.
