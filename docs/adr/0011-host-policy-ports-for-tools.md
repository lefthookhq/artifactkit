# ADR 0011 — Host policy ports, so a host can run the kit's tools unchanged

**Status:** proposed · **Date:** 2026-12-15

## Context

Left Hook (lefthook.com, `apps/internal-mcp`) wants to stop maintaining its own artifact MCP tools and mount
`createArtifactTools` end to end. Today it keeps eight hand-written tools (`apps/internal-mcp/src/artifacts/tools.ts`),
a use-case layer (`use-cases.ts`), a validator (`validate.ts`), a password hasher (`share-password.ts`) and an etag
repository (`repository.ts`), and only borrows the kit for serving, comments and the upload ledger *type*
(`kit.ts`, `upload-ticket.ts`). seanspeaks.me already mounts the kit's tools, but it wraps them: it filters names,
rewrites descriptions, normalizes `html` before the call, and re-parses each result's JSON text to rewrite URLs
(`src/artifacts/mcp.ts`, `registerArtifactMcpTools`, `withStaffViewLinks`, `withUploadOrigin`). Two hosts doing the same
wrapping is the signal that the seams are missing in the kit, not that the hosts are special.

This ADR lists what is different between the kit's tool surface and Left Hook's, **verified against the code on
`feat/agent-authored-comments` (8a393c2)**, and decides which differences become host-configurable ports. It does not
change what the kit does by default: every port below defaults to today's behaviour, so an existing host upgrades
without a line of config.

### The differences, checked

A prior analysis listed nine gaps. Each was re-read in code. Two are smaller than reported.

| # | Claim | Verified? | Evidence |
|---|---|---|---|
| 1 | Kit reads, lists and comments are owner-only; Left Hook is staff-wide read, owner-only write | **Yes.** Every read path checks the owner: `artifact_get` (`mcp/tools.ts:595`), `artifact_list` (`:598`, `store.list(owner)`), `artifact_search` (`:614`), `artifact_comments`/`reply`/`add`/`resolve`/`events`/`review`/`restore` through `requireOwner` (`application/review.ts:11`), state tools (`:669,683,699`). Left Hook: "Any allow-listed staff member may read any artifact" (`use-cases.ts` header; `listArtifacts` has no owner filter, `mine` is optional). | 
| 2 | Kit store has no etag and keys bodies `${id}/${version}`; Left Hook has an etag repo with nonce'd keys and `ownerOrgId` | **Partly.** `ArtifactWriteOptions` has `expectVersion` and `expectShareToken`, no etag (`ports/index.ts:40`); `bodyKey` is `${id}/${version}` (`domain/artifact/artifact.ts:400`). But `putWithBodies` (`ports/index.ts:64`) already lets an adapter nonce its own keys and keep the mapping, as Left Hook's read facade does in `kit.ts`. The real gap is the *token*: `mutate` (`application/artifacts.ts:500`) cannot hand an adapter the etag it read. `ownerOrgId` has no home: `ArtifactMeta` has no org field. |
| 3 | Share-password hash: kit PBKDF2, Left Hook scrypt, no hasher port | **Yes.** `share-password.ts:50` (`pbkdf2-sha256$` prefix), verified at `http/handler.ts:354`, hashed in `application/artifacts.ts:225`. Left Hook stores `scrypt$16384$8$1$…`. `verifySharePassword` returns `false` for any other prefix, so a Left Hook link served by the kit's handler would never unlock. The file's own header (`:11-15`) says the stored value names its algorithm "so a node-only adapter can add scrypt later". |
| 4 | Validator: kit regex, Left Hook cheerio, fragment wrapping with a note to the agent | **Yes, with a correction.** `validatePage` is regex (`domain/policy/contract.ts:35-48`) and is called *inside the aggregate* (`artifact.ts:209,287`), so a host cannot substitute it. The kit does have a fragment normalizer, `normalizeFragmentDetailed` (`domain/policy/fragment.ts`) which already reports `wrapped` and `title`, but wrapping is opt-in per call (`normalize: true`, `tools.ts:175`) and nothing surfaces the outcome. Left Hook wraps **always** and answers with a `note` (`tools.ts:94`, `ADDED_NOTE`). |
| 5 | Upload ticket path and signer differ; redeem is a separate function | **Yes.** See ADR 0012. |
| 6 | Response shapes and error codes differ | **Yes.** Kit `view()` (`tools.ts:492`) returns `url: /v/{id}`, `shareUrl`, `versions[]`, `passwordProtected`, `capabilities`, `contract`. Left Hook returns `viewerUrl`, `bytes`, `shared`, `mine`, `note`, `total`/`returned`, `created`, `revoked`, `versionsDeleted`, `versionViewerUrl`, and shows `shareUrl` only to the owner. Errors: kit `{error, message, ...detail}` with `DomainErrorCode`; Left Hook throws `McpServerError` codes `RESOURCE_NOT_FOUND` etc. through its own registry. |
| 7 | No `ARTIFACTS_WRITES_PAUSED`-style switch | **Yes.** Left Hook guards six tools (`tools.ts:368-376`) and the upload redeem (`upload-endpoint.ts`, `paused`). The kit has no switch and no error code for it (`DomainErrorCode` has no `unavailable`, `domain/errors.ts:5`). |
| 8 | `createArtifactTools` has no `only` option, so unwired tools still list | **Yes, and wider than reported.** `registerArtifactTools` has `only` (`tools.ts:883-893`) but it filters registration, while `tools.call(name)` on the returned object still executes any tool. `createArtifactTools` has none. Its own filter (`:810-816`) hides only events, usage, upgrade, restore and resolve; `webhook_*`, `artifact_state_*`, `artifact_data` and `artifact_upload_url` are always listed even when `deps.webhooks`, `deps.state`, `deps.caps.docs` or `deps.caps.tickets` is absent, and then answer `unsupported` at call time. seanspeaks.me comments on exactly this (`mcp.ts` header). |
| 9 | Id format override needed | **No, already supported.** `ARTIFACT_ID_PATTERN` accepts `art_[a-z0-9]{16}` **or** 22-char base64url (`artifact.ts:25`), and `nodeRuntime({ ids })` swaps the id source (`adapters/runtime/node.ts:83`). Left Hook's 22-char ids work today (the kit's own `docs/integrate-internal-mcp.md` says so). Two paper cuts remain: the `ARTIFACT_ID` schema example says `art_…` (`tools.ts:84`), and ticket ids come from `ids.shareToken()` (43 chars, `application/upload.ts:110`) which Left Hook's ledger rejects (its zod regex is 22 chars, `admin-dashboard/lib/artifacts/upload-tickets.ts:19`); that second one belongs to ADR 0012. |

One thing the analysis did not list matters more than several that it did. Under staff-wide read, the kit's `view()`
would show **`shareUrl` to every reader**, and a share URL is a bearer capability. Left Hook hides it unless the caller
owns the artifact (`tools.ts:90`). Any read-scope port has to carry that redaction, or it widens access it was meant to
only widen for *reading the page*.

## Decision

**Add a small set of optional host ports around `createArtifactTools`. Each has a default equal to current
behaviour. None changes a default in a minor release.**

Ports, in the order a host meets them:

1. Tool selection (`only`, `except`, `hideUnwired`)
2. Authorization policy (`ArtifactPolicy`: who may read, list, comment on, write, manage)
3. Page policy (`PagePolicy`: normalize default, validator, notes)
4. Password hasher (`SharePasswordHasher`, verify-both)
5. URL builder (`UrlBuilder`)
6. Write gate (`WriteGate`: pause switch, tools and upload redeem)
7. Response decoration (`ToolResponses`, `describe`) and result fields the kit already knows but drops
8. Owner metadata (`Principal.org`, `ArtifactMeta.ownerOrg`)
9. Store concurrency token (optional, last, probably not needed)

### 1. Tool selection

```ts
interface ToolOptions {
  /** List and answer only these tools. Unknown names throw at construction. */
  readonly only?: readonly string[];
  /** List and answer everything except these. `only` wins if both are given. */
  readonly except?: readonly string[];
  /**
   * Do not list a tool whose dependency is not wired (`webhook_*` without `deps.webhooks`,
   * `artifact_state_*` without `deps.state`, `artifact_data` without `deps.caps.docs`,
   * `artifact_upload_url` without `deps.caps.tickets`). Default false (today); the next major flips it.
   */
  readonly hideUnwired?: boolean;
}
```

`specs` and `call` apply the same filter, so a tool that is not listed cannot be called: today's unlisted-name answer
(`invalid`, "Unknown tool", `tools.ts:830`) is reused, which keeps the answer identical for "never existed" and "not
allowed here". `registerArtifactTools`'s existing `only` keeps its meaning and now passes through. A named group
helper (`TOOL_GROUPS.read`, `.comment`, `.write`, `.share`, `.state`, `.webhook`) is exported because ADR 0013 needs
role-to-tool sets and Left Hook needs "staff tools" without retyping names.

Left Hook: `only: ['artifact_publish','artifact_update','artifact_upload_url','artifact_get','artifact_list','artifact_share','artifact_unshare','artifact_delete']`
(its current eight), then adds `artifact_comments`, `artifact_comment_reply`, `artifact_comment_add` as it wants them.

### 2. Authorization policy

```ts
type ArtifactAction = 'read' | 'comment' | 'write' | 'manage';

interface ArtifactPolicy {
  /** May this principal do this to this existing artifact? `tool` is for audit and for hosts that need it. */
  authorize(input: {
    readonly principal: Principal;
    readonly action: ArtifactAction;
    readonly meta: ArtifactMeta;
    readonly tool: string;
  }): boolean | Promise<boolean>;

  /**
   * What `artifact_list` and `artifact_search` enumerate. `owner` is today's behaviour. `all` needs
   * `ArtifactStore.listAll`; a store without it makes `all` an `unsupported` error, not a silent fallback.
   */
  scope?(input: { readonly principal: Principal; readonly mine?: boolean }):
    | { readonly kind: 'owner'; readonly owner: string }
    | { readonly kind: 'all' };
}

interface ArtifactStore {
  // existing members unchanged
  listAll?(options: { readonly limit: number }): Promise<{ readonly items: ArtifactMeta[]; readonly total: number }>;
}
```

Tool-to-action mapping, fixed by the kit (a host cannot change it, only answer it):

| action | tools |
|---|---|
| `read` | `artifact_get`, `artifact_review`, `artifact_comments`, `artifact_events`, `artifact_state_get`, `artifact_state_list`, single-artifact `artifact_search` |
| `comment` | `artifact_comment_reply`, `artifact_comment_add`, `artifact_comment_resolve` |
| `write` | `artifact_update`, `artifact_restore`, `artifact_upload_url` (update), `artifact_state_set` |
| `manage` | `artifact_share`, `artifact_unshare`, `artifact_delete` |

`artifact_publish` is not an action on an existing artifact; the host's auth policy (`mcp/auth.ts`) already decides who
may call it. `artifact_data` keeps going through the capability service's level (`tools.ts:718`) and is untouched.
`webhook_*` are owner-scoped to `principal.id` and untouched.

**Default is `ownerOnlyPolicy`**: `authorize` is `meta.owner === principal.id` for every action, `scope` is
`{kind:'owner', owner: principal.id}`. A denial keeps the code and wording each tool uses today (`artifact_get` is
`forbidden`, the review family is `not_found`, `application/review.ts:11`), so no existing agent sees a new error.

The use cases currently take an `owner: string` and call `requireOwner` themselves (`review.ts`, `search.ts`,
`listArtifacts`). They gain the same escape hatch `updateArtifact` already has, `authorised: true`
(`application/artifacts.ts:146`, added for the admin-grant route): the MCP layer calls the policy first, and passes
`authorised` when the policy allowed a non-owner. The author of a comment stays `principal.id`, never the owner.

Built-ins exported from `@artifactkitdev/core/mcp`:

- `ownerOnlyPolicy` (the default).
- `staffReadPolicy({ isStaff })`: `read` and `comment` for `isStaff(principal)`; `write` and `manage` for the owner;
  `scope` is `all` for staff.
- ADR 0013 adds `accessSettingsPolicy(deps)`, built on `createCapabilityService(deps).context(...)` and `levelFor`
  (ADR 0006), for guests.

**Capability redaction.** `view()` takes the viewer's allowed actions and includes `shareUrl` only when `manage` is
allowed, `passwordProtected` only when `read` is. This is a behaviour change for no one today (owner-only means the
caller always has `manage`) and the guard that makes staff-wide read safe.

Left Hook: `staffReadPolicy({ isStaff: () => true })`, because internal-mcp's own OAuth already admits only staff.
Its `mine: true` argument maps to `scope({mine:true})` returning `owner`; the kit's `artifact_list` schema gains an
optional `mine` (ignored when the scope is already `owner`).

### 3. Page policy: normalize, validate, notes

```ts
interface PageNote { readonly code: string; readonly message: string }   // e.g. 'wrapped_fragment', 'added_doctype'

interface PagePolicy {
  /**
   * Prepare html before validation. `requested` is the caller's `normalize` flag. Default: wrap only
   * when requested (today). A host that always wraps ignores `requested`.
   */
  normalize?(input: { readonly html: string; readonly title?: string; readonly requested: boolean }):
    { readonly html: string; readonly notes: readonly PageNote[] };
  /** Throw `invalid` (with `detail.problems: string[]` for several) or return the report. */
  validate?(html: string, limits: Limits): PageReport;
}

interface Deps { readonly pages?: PagePolicy }   // additive
```

`Artifact.create` and `Artifact.update` call `validatePage(input.html, input.limits)` directly
(`artifact.ts:209,287`); they gain an optional `validate` in their input, passed by `publishArtifact`/`updateArtifact`
from `deps.pages?.validate`, exactly how `limits` is already passed. The domain does not import a host validator; the
application layer injects it. The kit's regex validator stays the default and stays dependency-free.

**Result notes channel.** `publishArtifact` returns `{ meta }`; it gains `notes`. `updateArtifact` returns bare
`ArtifactMeta` (`artifacts.ts:149`) and changing that is breaking, so a new `updateArtifactDetailed` returns
`{ meta, notes }` and `updateArtifact` becomes its thin wrapper. The tools put notes in the payload as
`notes: PageNote[]` and, for readers of the older Left Hook shape, `note: string` (first note's message) when exactly
one exists. The built-in default normalizer produces `wrapped_fragment` and `added_doctype` from
`normalizeFragmentDetailed`, so a host that passes `normalize: true` gets the same note text with no configuration.

Left Hook: `normalize` ignores `requested` (always), `validate` is its cheerio `checkHtml`, notes carry
`ADDED_NOTE.shell` and `ADDED_NOTE.doctype` verbatim. Multi-problem errors (`N problems:\n- …`) are an `invalid`
whose `detail.problems` the response hook (section 7) can render however Left Hook wants.

### 4. Password hasher, verify-both

```ts
interface SharePasswordHasher {
  /** Prefix this hasher writes and recognises, e.g. 'pbkdf2-sha256$' or 'scrypt$'. */
  readonly prefix: string;
  hash(password: string): Promise<string>;
  verify(password: string, stored: string): Promise<boolean>;
}

interface Deps {
  /** `current` writes new hashes; every listed hasher can verify. Default: the built-in PBKDF2. */
  readonly passwordHashers?: { readonly current: SharePasswordHasher; readonly accept?: readonly SharePasswordHasher[] };
}
```

`hashSharePassword` and `verifySharePassword` become wrappers that pick by prefix (the stored value already names its
algorithm, `share-password.ts:11-15`), so the built-in PBKDF2 hasher is always implicitly in `accept`. The unlock proof
is an HMAC keyed by the **stored string** (`share-password.ts:106`), not by the algorithm, so mixed hashes change
nothing about proofs, and a rotation of the password still kills every proof.

Left Hook: `current` is a `scrypt$16384$8$1$` hasher wrapping its existing `scryptSync` code; `accept` is empty
(PBKDF2 is implicit). Links Left Hook created keep verifying; links created through the kit before this change keep
verifying. No migration, no rehash. **Rehash-on-verify is deliberately out of scope**: the serving path is read-only on
Left Hook (`kit.ts`: "This facade deliberately offers reads only"), and verifying must not need a write.

### 5. URL builder

```ts
interface UrlBuilder {
  /** Where a person opens the artifact. Default `${baseUrl}/v/${id}` (+ `?v=` for a version). */
  view(id: string, version?: number): string;
  /** Default `${baseUrl}/s/${token}`. */
  share(token: string): string;
  /** Default: the path the kit minted (`/api/artifacts/{scope}/upload/{ticket}`); see ADR 0012. */
  upload(scope: string, ticket: string): string;
}
interface ToolOptions { readonly urls?: UrlBuilder }   // `baseUrl` keeps working and feeds the default
```

This replaces seanspeaks.me's re-parse-the-JSON-text step. Left Hook: `view` is `${adminUrl}/artifacts/${id}?v=`,
`share` is `${artifactsOrigin}/s/${token}`, `upload` is `${artifactsOrigin}/u/${scope}/${ticket}`.

### 6. Write gate

```ts
type WriteGateState = { readonly open: true } | { readonly open: false; readonly message: string };
interface WriteGate { check(): WriteGateState | Promise<WriteGateState> }
interface Deps { readonly writeGate?: WriteGate }
```

A new `DomainErrorCode` `unavailable` (HTTP 503 with `Retry-After: 30` in `http/json.ts`; additive to the union).
Consumed in three places, so it lives on `Deps` and not on `ToolOptions`:

- the MCP tools that mutate: `artifact_publish`, `artifact_update`, `artifact_upload_url`, `artifact_share`,
  `artifact_unshare`, `artifact_delete`, `artifact_restore`, `artifact_state_set`, `artifact_data` writes,
  the comment writers, `webhook_subscribe`, `webhook_delete`;
- the REST handler's POST/PUT/PATCH/DELETE routes (not the inbound engagement callback, which only records facts);
- `redeemUpload`, checked **before** `take`, so a paused upload does not spend the ticket (Left Hook's order,
  `use-cases.ts` `redeemUpload`: size, then paused, then take).

Reads, including `artifact_get` and serving, are never gated. Default: no gate, byte for byte today.
Left Hook: `check: async () => env.ARTIFACTS_WRITES_PAUSED === 'true' ? { open: false, message: 'Artifact changes are temporarily paused for storage migration. Viewing remains available. Please retry later.' } : { open: true }`,
evaluated per call, which is what its env-read-per-request design already assumes.

### 7. Response decoration

```ts
interface ToolResponses {
  /** Final say on a successful payload before serialisation. May return a new object. */
  success?(ctx: {
    readonly tool: string; readonly principal: Principal; readonly args: Readonly<Record<string, unknown>>;
    readonly payload: Record<string, unknown>; readonly meta?: ArtifactMeta;
    readonly notes: readonly PageNote[]; readonly allowed: ReadonlySet<ArtifactAction>;
  }): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Map a failure. Return a result, return undefined for the kit's own shape, or throw a host error. */
  failure?(ctx: { readonly tool: string; readonly error: unknown; readonly code: DomainErrorCode | 'internal' }): ToolResult | undefined;
}
interface ToolOptions {
  readonly responses?: ToolResponses;
  /** Adjust a spec before it is listed: description text, trimmed schema properties. */
  readonly describe?: (spec: ToolSpec) => ToolSpec;
}
```

`failure` may throw because Left Hook's registry converts thrown `McpServerError` into its wire errors; returning a
`ToolResult` alone would not reach that layer. `describe` is what seanspeaks.me does by hand (it appends host
sentences to `artifact_publish` and `artifact_share` descriptions) and what Left Hook needs to keep its long
`CONTRACT` paragraph and to remove `capabilities`/`contract` from the publish schema (its host serves none; the
store's `keepsRuntimeDeclaration` is false, so a stray one is refused anyway, `artifacts.ts:188`).

The kit also already **knows** several facts it throws away, and Left Hook reports them. Added to the use cases'
returns and to the default payloads (additive keys, so no default shape loses anything): `created` (a share call that
minted a token; `shareArtifact` has it implicitly at `:244`), `revoked` (unshare removed a token), `bytes` (size of the
current version), `total` (from `listAll`). `viewerUrl` is an alias of `url` in the default payload; `mine` and
`shared` are Left Hook decorations (`mine = principal.id === meta.owner`, `shared = Boolean(shareUrl)`), computed in
`success` from `meta`.

### 8. Owner metadata

```ts
interface Principal { readonly id: string; readonly label?: string; readonly org?: string }   // additive
interface ArtifactMeta { readonly ownerOrg?: string }                                           // additive
interface StoreCapabilities { readonly keepsOwnerOrg?: boolean }                                // like keepsRuntimeDeclaration
```

`publishArtifact` takes `ownerOrg` from the principal; a store that does not keep it says so and the use case drops
it rather than failing (an org is advisory, unlike a capability declaration, which `assertStoreKeepsDeclaration`
refuses to lose). The kit never reads `ownerOrg` to authorize; hosts do, in their `ArtifactPolicy`. Left Hook's
`ownerOrgId` is exactly this.

### 9. Store concurrency token (only if needed)

Left Hook's repository is read-modify-replace with an etag (`MetaRead { meta, etag }`, `replaceMeta(meta, etag)`). The
kit's contract is `expectVersion`. Mapping one to the other without a port change is possible, because
`putWithBodies` lets an adapter nonce its bodies and remember the version-to-key mapping, and an adapter built **per
invocation** (what seanspeaks.me does) can remember the etag from its last `get`. It is fragile: it is correct only if
nothing re-reads the same id between `load` and commit, which `mutate` does not promise.

If a host needs it guaranteed, the optional extension is:

```ts
interface ArtifactStore { getWithToken?(id: ArtifactId): Promise<{ meta: ArtifactMeta; token: string } | null> }
interface ArtifactWriteOptions { readonly expectToken?: string }
interface StoreCapabilities { readonly conditionalToken?: boolean }
```

`mutate` uses it when present and falls back to `expectVersion` otherwise. **Recommendation: do not build this now.**
Left Hook already has `postgres-repository.ts` and an admin-API repository beside the Blobs one, and
`docs/integrate-internal-mcp.md` lays out the move to the kit's Postgres adapter, where `expectVersion` is a single
conditional `UPDATE`. If that move happens, section 9 is moot. It is here so the choice is made deliberately.

## Consequences

- A host that sets none of these gets today's kit. Existing mounts are unaffected; the one behavioural addition,
  capability redaction of `shareUrl`, cannot change what an owner-only mount returns.
- Left Hook can mount `createArtifactTools` with a fixed config object and delete `tools.ts`, `use-cases.ts`,
  `validate.ts` (kept as the `PagePolicy`), `share-password.ts` (kept as a hasher) and the three result-shape helpers.
  It keeps its own validator, hasher and repository as **adapters** behind ports, which is where they belonged.
- seanspeaks.me can delete `withStaffViewLinks`, `withUploadOrigin` and its description patching in favour of
  `urls`, `responses` and `describe`.
- `ArtifactPolicy` is the single place where "who may" is decided for tools. ADR 0013 reuses it for guests rather
  than adding a second authorization path.
- The kit grows surface that only some hosts use. The mitigation is the same as ADR 0010's: everything is optional,
  documented in one table (`docs/agent-allowances.md`), and covered by a test that asserts the **default** payloads are
  unchanged byte for byte (golden fixtures per tool).
- **Unknowns.** (a) Whether Left Hook's agents and skills depend on exact tool descriptions: unknown; the adoption
  step below diffs `tools/list` before flipping. (b) `listAll` over a store with thousands of artifacts: Left Hook's
  `listMetas` already loads every meta and sorts in memory, which is O(n) per call; the kit's version must be limited
  by the store, and this is untested at Left Hook's scale. (c) Left Hook keeps `artifact_list` sorted by `updatedAt`
  desc; the kit store's `list` order is adapter-defined. `listAll` must specify its order.

## Alternatives considered

- **Keep Left Hook's tools and share only the use cases.** Which is what `docs/integrate-internal-mcp.md` proposed
  ("tool handlers stay"). It leaves two tool surfaces to keep in sync and is the state we are leaving.
- **A host subclass or override map per tool.** Maximum flexibility, but every override re-implements the rules the kit
  exists to own (version guard, owner check, validation). Ports at the *decision* points keep the rules in one place.
- **One mega `HostConfig` object.** Rejected: small named ports are separately testable and separately releasable,
  which is what the PR order below relies on, and it matches how the kit already grows (`deps.caps.*`, one optional
  port at a time).
- **Ship the cheerio validator and the scrypt hasher in the kit.** The kit has no runtime dependencies
  (`package.json`) and scrypt is node-only while the default must run on Workers (`share-password.ts:11-15`). Hosts
  supply them; an optional `adapters/node-scrypt` subpath for the hasher is cheap and can come later.
- **Make staff-wide read a boolean (`readScope: 'staff'`).** It would work for Left Hook and fail for the next host
  (an org-scoped read, a team-scoped read, ADR 0013's guests). A policy function is the same code with room.

## Implementation notes

Order of PRs, each independently releasable as a minor, each with golden tests proving default output unchanged. Sizes
are rough diff sizes (S under 150 lines, M under 500, L over).

1. **Tool selection** (`only`, `except`, `hideUnwired`, `TOOL_GROUPS`; `call()` refuses unlisted). S.
2. **UrlBuilder, `describe`, `ToolResponses`, additive result fields** (`created`, `revoked`, `bytes`, `viewerUrl`),
   `Principal.org`/`ArtifactMeta.ownerOrg`/`keepsOwnerOrg`. M. After this alone seanspeaks.me can drop its wrapping.
3. **WriteGate and `unavailable`** (tools, REST handler; the redeem hook lands with ADR 0012 PR 4). S.
4. **SharePasswordHasher.** S. The built-in PBKDF2 moves behind the interface unchanged; a test pins the stored format.
5. **PagePolicy, `notes`, `updateArtifactDetailed`.** M. `Artifact.create/update` take an injected `validate`.
6. **ArtifactPolicy**: tool-to-action table, `authorised` through `review.ts`/`search.ts`/`listArtifacts`,
   `ArtifactStore.listAll` (memory and Postgres implementations), `mine`, `shareUrl` redaction, `staffReadPolicy`. L, the
   riskiest, and the one that makes staff-wide read possible. A test iterates every tool and asserts the default
   policy returns the same code as before.
7. *(Optional, decide with Left Hook)* **Store concurrency token.** M.
8. **Left Hook adoption** (in the lefthook.com repo, not this one): (a) a `kit-tools.ts` that builds the config above;
   (b) a contract test that records every current tool's `tools/list` entry and a golden result per tool, and fails on
   a difference outside a named allow-list; (c) run both surfaces in shadow in a branch deploy, kit surface behind the
   same tool names; (d) flip read tools, then write tools, one release apart; (e) delete the hand-written tools.
   Rollback at every step is "point the registry back", because the data layout never changes.
