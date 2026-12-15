# ADR 0012 — Upload tickets and redemption as a pluggable route

**Status:** proposed · **Date:** 2026-12-15

## Context

`artifact_upload_url` lets an agent hand a large page to the server without carrying it through its own context: the
tool mints a one-time ticket, the agent `PUT`s the page to a URL, and the page is published or updated exactly as
`artifact_publish`/`artifact_update` would. The kit has this end to end (ADR 0007 section 8): `mintUploadTicket` and
`redeemUpload` in `application/upload.ts`, the ledger port in `ports/upload-ticket.ts`, and the route in
`http/upload.ts`, mounted by `createApiHandler`.

Left Hook built the same feature first and the two are close but not compatible. Its notes already say the ledger is
"the shared Artifact Kit port (`UploadTicketLedger`, `@artifactkitdev/core/ports`), so a later move onto the kit's own
upload route can reuse these adapters unchanged" (`apps/internal-mcp/src/artifacts/upload-ticket.ts`). The ledger does
carry over. Everything around it does not, and one difference is architectural.

### What differs, checked against both codebases

| | Kit (`feat/agent-authored-comments`) | Left Hook (`internal-mcp/src/artifacts`) |
|---|---|---|
| URL path | `/api/artifacts/{scope}/upload/{ticket}`, hard-coded in `mintUploadTicket` (`application/upload.ts:119`) and matched by `UPLOAD_PATH` (`http/upload.ts:17`) | `/u/{scope}/{ticket}` on the artifacts origin (`upload-route.ts` `UPLOAD_PATH`; tool builds `${origin}/u/…`) |
| Token | `ut1.<id>.<scope>.<exp>.<sig>`, `sig` from `deps.runtime.signer` (HMAC-SHA256, **hex**, the same signer as view tokens, `application/upload.ts:118`) | same `ut1.<id>.<scope>.<exp>.<sig>` layout, `sig` is HMAC-SHA256 **base64url** under its own domain string `lh-artifact-upload.v1.` (`upload-ticket.ts`) |
| Ticket id | `ids.shareToken()`: 43 chars (`upload.ts:110`) | 22 chars; the admin ledger validates `^[A-Za-z0-9_-]{22}$` (`admin-dashboard/lib/artifacts/upload-tickets.ts:19`) |
| Ledger | port `UploadTicketLedger { put, take }`; `put` returns `void` | same port; its Postgres `put` returns **false** when the owner holds 20 live tickets (`MAX_OUTSTANDING_TICKETS_PER_OWNER`), which the port cannot express |
| Where redeem runs | inside `createApiHandler`, before auth (`http/api.ts`, "The ticket in the URL is the credential here") | **its own Netlify function** (`upload-endpoint.ts`), so the page function stays small; a bundle test pins both |
| Who may update | `assertMayUpdate`: owner or an `admin` grant, via `createCapabilityService` (`upload.ts:75`) | owner only |
| Pause | none | `paused` checked after the size check and **before** `take`, so a paused upload does not burn the ticket |
| Errors | all ticket faults are `forbidden`; no empty-body check; no "ticket spent" wording | `gone` (410) for expired/used, `too_large` 413, `limit` 429, `unavailable` 503 + `Retry-After`; an empty body is refused before `take`; any failure after `take` says "this ticket is now spent" and sets `ticketSpent: true` |
| Response | `{ operation, ...view(meta) }` | `{ ok, operation, id, version, title, bytes, url, viewerUrl, note? }` |
| Body checks | bounded read, strict UTF-8 | same, plus a host-specific limit on the JSON-escaped size (Blobs envelope) |
| Host check | the handler's `artifactsHost` | `isArtifactsHostRequest`: 404 on any other host, because Netlify routes every path on every alias |

### The architectural difference

Left Hook redeems from a **separate function** because redeem runs the validator (cheerio, about 1 MB bundled) and the
page-serving function is kept free of it so share links and staff views start fast. The kit's redeem lives beside the
whole REST handler. Even with the validator injected (ADR 0011 section 3), `application/upload.ts` imports
`createCapabilityService` (`:30`) for the update check and `application/artifacts.ts` for the use cases, so a separate
bundle that imports `redeemUpload` today also pulls the capability runtime and the comment code reachable from
`Deps`. How large that graph is, **has not been measured** and this ADR does not guess; the first PR below measures it.

The other half is wire compatibility. A ticket is valid for at most 15 minutes (`MAX_TICKET_TTL_SECONDS`, 900), so a
cutover that cannot verify the old format only costs a drain window. But a **codec** that accepts the host's existing
tokens makes the cutover free, and is a smaller idea than "everyone use the kit's format".

## Decision

**Make the upload route a first-class, separately importable unit with four host seams: where it lives, how a ticket
is signed, how it answers, and what it checks before it spends the ticket. The defaults reproduce today's route
exactly.**

### 1. A route factory, importable on its own

```ts
// @artifactkitdev/core/upload  (new subpath export)
function createUploadRoute(options: UploadRouteOptions): (request: Request) => Promise<Response | null>;

interface UploadRouteOptions {
  readonly deps: UploadDeps;
  readonly paths?: UploadPaths;            // default: the current /api/artifacts/{scope}/upload/{ticket}
  readonly codec?: TicketCodec;            // default: the current ut1 over runtime.signer
  readonly responder?: UploadResponder;    // default: the current JSON
  readonly guards?: UploadGuards;
}

/** Only what redeem touches. `Deps` is a structural superset, so every existing caller still type-checks. */
type UploadDeps = Pick<Deps, 'store' | 'bodies' | 'runtime' | 'limits' | 'caps' | 'pages' | 'writeGate'>;
```

It returns `null` when the request does not match `paths`, so a host can chain it before its own routing; the
Left Hook function turns `null` into its own 404. `Deps` has a **required** `comments: CommentStore`
(`application/artifacts.ts`); `UploadDeps` drops it, because a size-pinned function should not have to fabricate a
comment store that throws.

`createApiHandler` keeps mounting the same route through the same factory, so there is one redeem path, not a REST one
and a function one.

**Import-graph rule.** `@artifactkitdev/core/upload` imports only `domain/`, `ports/`, `application/artifacts.ts`,
`application/upload.ts` and `http/json.ts`. The capability-runtime check in `assertMayUpdate` becomes an injected
`UploadAuthorizer`:

```ts
interface UploadGuards {
  /** Runs first. Return a Response to stop (host mismatch, maintenance). Left Hook: its host check. */
  readonly before?: (request: Request) => Response | null | Promise<Response | null>;
  /** May this minter update this artifact now? Default: the owner. `createApiHandler` passes the capability-based rule. */
  readonly mayUpdate?: (input: { artifactId: string; by: string }) => Promise<boolean>;
  /** Refuse a body before the ticket is spent, after the size check. Left Hook: the empty-body check. */
  readonly beforeTake?: (input: { declaredBytes: number | null; operation: 'publish' | 'update' }) => void | Promise<void>;
  /** After the read, before the use case. Left Hook: the JSON-escaped envelope limit. Throws `quota_exceeded`. */
  readonly afterRead?: (html: string) => void | Promise<void>;
}
```

`tests/architecture.test.ts` already enforces import direction between layers; a sibling test enforces this subpath's
allowed imports and a **bundle budget** (a number to be set from the measurement in PR 1). The budget lives in the kit
so a regression is caught where it is introduced, not in Left Hook's bundle test a release later.

### 2. Paths

```ts
interface UploadPaths {
  /** The path (or absolute URL) a minted ticket is redeemed at. */
  build(scope: string, ticket: string): string;
  /** Recognise an incoming request. */
  match(url: URL): { readonly scope: string; readonly ticket: string } | null;
}
```

Default: `/api/artifacts/{scope}/upload/{ticket}`. Left Hook: `/u/{scope}/{ticket}` with its existing character classes.
`mintUploadTicket` stops hard-coding the path: it returns `{ ticket, scope, expiresAt, maxBytes }` and the *tool* asks
`paths.build` (or ADR 0011's `UrlBuilder.upload`), which is what seanspeaks.me already does by rewriting the origin on
the result (`withUploadOrigin`). `MintedUpload.path` stays, derived from `paths` for current callers.

### 3. Signer: a codec, not a new signer

```ts
interface TicketCodec {
  sign(input: { readonly id: string; readonly scope: string; readonly exp: number }): Promise<string>;
  verify(ticket: string, scope: string, nowSeconds: number):
    Promise<{ readonly ok: true; readonly id: string } | { readonly ok: false; readonly reason: 'malformed' | 'bad_signature' | 'expired' | 'wrong_scope' }>;
}
```

The default codec is the current code (`ut1.<id>.<scope>.<exp>` signed by `runtime.signer`), unchanged in the bytes it
produces, so existing hosts and their in-flight tickets are unaffected. Left Hook wraps its existing `signTicket` and
`verifyTicket` (`upload-ticket.ts`) as a codec, so **tickets minted by the old hand-written tool verify in the
kit's route and the reverse**: no drain window, no dual deploy ordering. The distinct failure reasons are the reason
the codec returns them rather than a boolean, so the responder can say "expired" (410) differently from "not valid"
(403), as Left Hook does today.

Ticket ids: `IdSource` gains an optional `ticketId?(): string`, falling back to `shareToken()`. Left Hook supplies a
22-char generator so its ledger accepts what the kit mints.

### 4. Ledger

The port is unchanged except for one clarified rule: **`put` may throw `quota_exceeded`** to refuse a ticket (an owner
at the cap). Left Hook's `putUploadTicket` returns false; its adapter throws instead, and `mintUploadTicket` lets the
error through as the same `DomainError`. `UploadTicketLedgerCapabilities` gains `maxOutstandingPerOwner?: number` so
a UI or agent can be told. A **conformance suite** (like `asset-store.conformance.test.ts` and
`embed-grant-store.conformance.test.ts`, which already exist) is exported for ledger authors and pins the two
properties that matter: `take` is single-use under concurrent racing, and `take` ignores an expired record.
Left Hook's admin-API ledger and the in-memory one run it.

### 5. Responder and error codes

```ts
interface UploadResponder {
  ok(result: { operation: 'publish' | 'update'; meta: ArtifactMeta; notes: readonly PageNote[] }): Response;
  error(error: unknown): Response;
}
```

Default responder reproduces today's JSON and `errorResponse` mapping. Two `DomainErrorCode`s are added (additive):
`gone` (410: used or expired) and `unavailable` (503, shared with ADR 0011's write gate). Today every ticket problem is
`forbidden`; the default responder keeps that, and a codec's `expired` reason maps to `gone` only when the host opts
in with `responder`, so no existing client's handling changes silently. The "this ticket is now spent: request a new
one" suffix and `ticketSpent: true` become part of the **default** error detail for failures after `take`, because
telling an agent that retrying the same URL is pointless is correct for every host and it is a message, not a code.

### 6. Pause and the order of checks

`redeemUpload`'s order becomes, and is documented as the contract:

1. `guards.before`
2. codec: shape, signature, expiry, scope (no state touched; a ticket for another artifact is refused and **not** spent)
3. declared size against the cap (413, **not** spent)
4. `guards.beforeTake`, then ADR 0011's `writeGate.check()` (paused: `unavailable`, **not** spent)
5. `ledger.take` (single use; from here the ticket is spent whatever happens)
6. bounded read, `guards.afterRead`
7. the ordinary use case, as the minter: same validator (`deps.pages`), same version guard, same owner rule

This is Left Hook's order, plus the guard seams, and it is what makes "not spent" a promise an agent can rely on.

### 7. What stays out

- No CORS on this route (the caller is `curl`, not a page), as today.
- No cookie, no bearer: the ticket is the only credential, as today.
- The kit does not decide the `Host`/origin split. `guards.before` is where a host enforces it.

## Consequences

- Left Hook can delete `upload-route.ts`, the redeem half of `use-cases.ts`, and `upload-endpoint.ts`'s routing, and
  keep a ~40-line function that builds `createUploadRoute` with its codec, paths, guards and responder. Its separate
  function and size pin stay, as a deployment choice, enforced by the kit's own budget test too.
- seanspeaks.me can drop `withUploadOrigin`; its route (`app/api/artifacts/[scope]/upload/[ticket]/route.ts`) becomes
  a one-line mount.
- Existing hosts see nothing: default paths, codec, responder and guards are the current behaviour.
- The kit now has a stable, documented redeem contract, which also lets an agent be told exactly what a failed upload
  did to its ticket.
- **Unknowns.** (a) The actual size of the `core/upload` graph and whether `application/artifacts.ts` can be kept out of
  a size-pinned bundle at all (it imports events, declaration checks and the share-password module). If it cannot, the
  fallback is moving publish/update's pure parts into a smaller module, a larger refactor than this ADR assumes.
  (b) Left Hook's page function and upload function share one Netlify site; whether the pin survives importing the
  kit's `domain/` (a few hundred lines) is measurable but not measured. (c) Whether an artifact `update` through a
  ticket should ever be allowed to an `admin` grantee on Left Hook: today it is owner-only, and the kit's default
  (owner or admin grant) is wider; `guards.mayUpdate` lets Left Hook keep owner-only.

## Alternatives considered

- **Port Left Hook's route into the kit as-is** (`/u/…`, its signer). Fixes Left Hook, breaks every kit host that
  already hands out `/api/artifacts/…/upload/…` URLs, and bakes one host's naming into the core.
- **Make hosts re-sign into the kit's format and drain.** Works because tickets live minutes, but it makes cutover a
  two-step deploy and leaves nothing for the next host with a different format. A codec costs about the same code.
- **Leave redeem inside `createApiHandler` and tell hosts to mount the whole API on a second function.** Pulls the REST
  surface, comments and the capability runtime into a function that exists to avoid them.
- **Let the validator and `Deps` shape do the work (no new subpath).** The subpath is what makes "this bundle contains
  exactly this" checkable by a test rather than a convention.

## Implementation notes

Order of PRs, each independently releasable, none changing a default. ADR 0011 PRs 3 and 5 (write gate, page policy) are
prerequisites for step 4 here; the rest can ship in parallel.

1. **Measure and split.** New `@artifactkitdev/core/upload` subpath, `UploadDeps`, `UploadAuthorizer` (owner default;
   `createApiHandler` passes the capability rule), architecture test for allowed imports, a bundle-size check whose
   budget is set from the measured number. S/M. If this PR shows the graph cannot be made small, stop and revise this
   ADR before building the rest.
2. **TicketCodec and `ids.ticketId`.** Default codec byte-compatible, with a test that a ticket minted before and after
   the change verifies both ways. S.
3. **UploadPaths, `createUploadRoute`, UploadResponder, `gone` and `unavailable` codes.** `createApiHandler` mounts
   through the factory. M.
4. **Guards and the order of checks** (`before`, `beforeTake`, `afterRead`, `mayUpdate`, write gate, "ticket spent"
   detail). S/M.
5. **Ledger conformance suite and `put` may throw `quota_exceeded`.** S.
6. **Left Hook adoption** (lefthook.com repo): its codec, paths, guards and a ledger adapter that throws; shadow-run the
   kit route on a preview deploy beside the old one using tickets minted by the old tool (proves codec
   compatibility); flip `netlify.toml` `/u/*` to the new function; delete the old route code.
