# ADR 0011 — Host policy ports, so a host can run the kit's tools unchanged

**Status:** proposed · **Date:** 2026-12-15

**Amended:** 2026-12-15 (default visibility is host configuration; no prescribed rollout waiting period)

## Context

A host that already runs its own artifact MCP tools wants to stop maintaining them and mount `createArtifactTools`
end to end. Hosts like this typically keep a small set of hand-written tools, a use-case layer, a stricter page
validator, their own password-hash format and their own store with its own concurrency primitive, and borrow only
serving and comments from the kit. The ones that already mount the kit's tools wrap them: they filter names, rewrite
descriptions, normalize `html` before the call, and re-parse each result's JSON text to rewrite URLs. Several hosts
doing the same wrapping is the signal that the seams are missing in the kit, not that the hosts are special.

This ADR lists what differs between the kit's tool surface and what such a host needs, **verified against the code on
`main`**, and decides which differences become host-configurable ports. It does not change what the kit does by default:
every port below defaults to today's behaviour, so an existing host upgrades without a line of config.

### The differences, checked

Nine gaps were proposed. Each was re-read in code. Two are smaller than proposed.

| # | Claim | Verified? | Evidence |
|---|---|---|---|
| 1 | Kit reads, lists and comments are owner-only; a host wants team-wide read and comment with owner-only write | **Yes.** Every read path checks the owner: `artifact_get` (`mcp/tools.ts:595`), `artifact_list` (`:598`, `store.list(owner)`), `artifact_search` (`:614`), `artifact_comments`/`reply`/`add`/`resolve`/`events`/`review`/`restore` through `requireOwner` (`application/review.ts:11`), state tools (`:669,683,699`). A host with team-readable artifacts also needs a list that is not keyed by owner. | 
| 2 | Kit store has no etag and keys bodies `${id}/${version}`; a host store may use etags, nonce'd body keys and an owner organisation | **Partly.** `ArtifactWriteOptions` has `expectVersion` and `expectShareToken`, no etag (`ports/index.ts:40`); `bodyKey` is `${id}/${version}` (`domain/artifact/artifact.ts:400`). But `putWithBodies` (`ports/index.ts:64`) already lets an adapter nonce its own keys and keep the mapping. The real gap is the *token*: `mutate` (`application/artifacts.ts:500`) cannot hand an adapter the etag it read. `ownerOrgId` has no home: `ArtifactMeta` has no org field. |
| 3 | Share-password hash: kit PBKDF2, a host may already store another format, no hasher port | **Yes.** `share-password.ts:50` (`pbkdf2-sha256$` prefix), verified at `http/handler.ts:354`, hashed in `application/artifacts.ts:225`. A host with hashes in another format (for example a node-only KDF) would find `verifySharePassword` returns `false` for any other prefix, so its existing protected links would never unlock under the kit's handler. The file's own header (`:11-15`) says the stored value names its algorithm "so a node-only adapter can add another KDF later". |
| 4 | Validator: kit regex; a host may have a stricter parser-based validator and always wrap fragments, with a note to the agent | **Yes, with a correction.** `validatePage` is regex (`domain/policy/contract.ts:35-48`) and is called *inside the aggregate* (`artifact.ts:209,287`), so a host cannot substitute it. The kit does have a fragment normalizer, `normalizeFragmentDetailed` (`domain/policy/fragment.ts`) which already reports `wrapped` and `title`, but wrapping is opt-in per call (`normalize: true`, `tools.ts:175`) and nothing surfaces the outcome. A host may want to wrap **always** and answer with a note. |
| 5 | Upload ticket path and signer differ; a host may redeem in a separate function | **Yes.** See ADR 0012. |
| 6 | Response shapes and error codes differ | **Yes.** Kit `view()` (`tools.ts:492`) returns `url: /v/{id}`, `shareUrl`, `versions[]`, `passwordProtected`, `capabilities`, `contract`. A host has its own conventions for the viewer URL, byte counts, `mine`/`shared` flags, totals, notes, `created`/`revoked` flags, and may show `shareUrl` only to the owner. Errors: kit `{error, message, ...detail}` with `DomainErrorCode`; a host registry may need its own error type thrown. |
| 7 | No write-pause switch (for maintenance or a storage migration) | **Yes.** A host needs to refuse mutations in the tools and in upload redemption while keeping reads up. The kit has no switch and no error code for it (`DomainErrorCode` has no `unavailable`, `domain/errors.ts:5`). |
| 8 | `createArtifactTools` has no `only` option, so unwired tools still list | **Yes, and wider than reported.** `registerArtifactTools` has `only` (`tools.ts:883-893`) but it filters registration, while `tools.call(name)` on the returned object still executes any tool. `createArtifactTools` has none. Its own filter (`:810-816`) hides only events, usage, upgrade, restore and resolve; `webhook_*`, `artifact_state_*`, `artifact_data` and `artifact_upload_url` are always listed even when `deps.webhooks`, `deps.state`, `deps.caps.docs` or `deps.caps.tickets` is absent, and then answer `unsupported` at call time. Hosts that mount the tools work around this by hand-picking names. |
| 9 | Id format override needed | **No, already supported.** `ARTIFACT_ID_PATTERN` accepts `art_[a-z0-9]{16}` **or** 22-char base64url (`artifact.ts:25`), and `nodeRuntime({ ids })` swaps the id source (`adapters/runtime/node.ts:83`). A host with 22-char ids works today. Two paper cuts remain: the `ARTIFACT_ID` schema example says `art_…` (`tools.ts:84`), and ticket ids come from `ids.shareToken()` (43 chars, `application/upload.ts:110`) which a ledger with a different id shape may reject; that second one belongs to ADR 0012. |

One thing the list did not include matters more than several that it did. Under team visibility, the kit's `view()`
would show **`shareUrl` to every reader**, and a share URL is a bearer capability. A host would hide it unless the caller
owns the artifact. Any read-scope port has to carry that redaction, or it widens access it was meant to
only widen for *reading the page*.

## Decision

**Add a small set of optional host ports around `createArtifactTools`. Each has a default equal to current
behaviour. None changes a default in a minor release.**

Ports, in the order a host meets them:

1. Tool selection (`only`, `except`, `hideUnwired`)
2. Authorization policy (`ArtifactPolicy`: who may read, list, comment on, write, manage; `visibility: 'private' | 'team'`)
3. Page policy (`PagePolicy`: normalize default, validator, notes)
4. Password hasher (`SharePasswordHasher`, verify-both)
5. URL builder (`UrlBuilder`)
6. Write gate (`WriteGate`: pause switch, tools and upload redeem)
7. Response decoration (`ToolResponses`, `describe`) and result fields the kit already knows but drops
8. Owner metadata (`Principal.org`, `ArtifactMeta.ownerOrg`)
9. Store: hosts use the kit's Postgres adapter; no store-token port (decision)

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
role-to-tool sets and a host needs a named "team tools" set without retyping names.

Example: a host mounts only the publish, update, upload, get, list, share, unshare and delete tools at first, then adds the
comment tools as it wants them.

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
   * What `artifact_list` and `artifact_search` enumerate. `owner` is today's behaviour. `visible` needs
   * `ArtifactStore.listVisible`; a store without it makes `visible` an `unsupported` error, not a silent fallback.
   */
  scope?(input: { readonly principal: Principal; readonly mine?: boolean }):
    | { readonly kind: 'owner'; readonly owner: string }
    | { readonly kind: 'visible'; readonly owner: string; readonly org?: string };   // org: the caller's own, from `principal.org`
}

interface ArtifactStore {
  // existing members unchanged
  listVisible?(options: { readonly owner: string; readonly org?: string; readonly limit: number }): Promise<{ readonly items: ArtifactMeta[]; readonly total: number }>;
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
- `visibilityPolicy({ isTeamMember })`: reads `meta.visibility` (below). `private`: owner only for every action.
  `team`: `read` and `comment` for `isTeamMember(principal, meta)` (and, when `meta.ownerOrg` is set, only for a principal whose `org` equals it), `write` and `manage` still owner only. `scope` is
  `{kind:'visible', owner, org}`: the caller's own artifacts plus every `team` artifact **of the caller's organisation**
  (one store query, `listVisible`, below; `team` never crosses organisations, in listing, search or `total`),
  never "everything".
- ADR 0013 adds `agentKeyPolicy`, and `accessSettingsPolicy(deps)`, built on `createCapabilityService(deps).context(...)` and `levelFor`
  (ADR 0006), for guests.

**Visibility is a field, not an assumption.** Decision: an artifact is either `private` (owner
only) or `team` (team members read and comment). There is no "everyone on the team reads everything" default.

```ts
type Visibility = 'private' | 'team';
interface ArtifactMeta { readonly visibility?: Visibility }          // absent reads as 'private'
interface StoreCapabilities { readonly keepsVisibility?: boolean }   // a store that cannot keep it refuses 'team', like keepsRuntimeDeclaration
interface ArtifactStore {
  /** Owner's own plus every `team` artifact, newest change first. */
  listVisible?(options: { readonly owner: string; readonly org?: string; readonly limit: number }): Promise<{ readonly items: ArtifactMeta[]; readonly total: number }>;
}
```

The owner changes it with `artifact_visibility` (a `manage` tool: `{ id, visibility }`, owner only, audited by an
`artifact.visibility_changed` event) and it is shown in `view()`. **The default for new artifacts is host configuration, not a kit opinion** (amended): `defaultVisibility: 'private' | 'team'`, a
`Visibility` value or a function returning one (so an admin-level setting can change without a restart), on the host's
tool options. The kit's built-in default stays `'private'`, for safety. The default is read **once, when an artifact is
published**, and stamped on the artifact; changing it later never alters an artifact that already exists. The owner can
change any single artifact afterwards with `artifact_visibility`. A host that sets `'team'` on a store that does not keep
visibility (`keepsVisibility` false) fails at construction, not on the first publish. Absent means private, so nothing
existing becomes readable by an upgrade. A host with existing artifacts sets `team` on them **explicitly**, as part of its own data migration, not by a policy
default. `isTeamMember` is the host's function, and receives the artifact so it can apply its own team boundary (for example: any principal its auth layer admitted; `Principal.org` may
refine it for multi-org hosts).

**Capability redaction.** `view()` takes the viewer's allowed actions and includes `shareUrl` only when `manage` is
allowed, `passwordProtected` only when `read` is. This is a behaviour change for no one today (owner-only means the
caller always has `manage`) and the guard that makes team visibility safe.

Example: a host whose auth layer already admits only team members uses `visibilityPolicy({ isTeamMember: () => true })`.
A `mine: true` argument maps to `scope({mine:true})` returning `owner`; the kit's `artifact_list` schema gains an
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
`notes: PageNote[]` and, for hosts that expect a single message, `note: string` (first note's message) when exactly
one exists. The built-in default normalizer produces `wrapped_fragment` and `added_doctype` from
`normalizeFragmentDetailed`, so a host that passes `normalize: true` gets the same note text with no configuration.

Example: a host that always wraps fragments ignores `requested`, supplies its own parser-based `validate`, and puts its
own note text in `notes`. Multi-problem errors (`N problems:\n- …`) are an `invalid` whose `detail.problems` the
response hook (section 7) can render as the host prefers.

### 4. Password hasher, verify-both

```ts
interface SharePasswordHasher {
  /** Prefix this hasher writes and recognises, e.g. 'pbkdf2-sha256$' or 'argon2id$'. */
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

Example: a host whose stored hashes use another prefix supplies a `current` hasher for that format; `accept` is empty
(PBKDF2 is implicit). Hashes it already wrote keep verifying, and hashes written through the kit before this change keep
verifying. No migration, no rehash. **Rehash-on-verify is deliberately out of scope**: a serving path may be read-only,
and verifying must not need a write.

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

This replaces hosts' re-parse-the-JSON-text step. Example: a host whose viewer lives on another origin sets `view` to
that viewer's URL, `share` to its public artifact origin, and `upload` to its own redemption path.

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
- `redeemUpload`, checked **before** `take`, so a paused upload does not spend the ticket (order: size, then paused, then take).

Reads, including `artifact_get` and serving, are never gated. Default: no gate, byte for byte today.
Example: `check: async () => isPaused() ? { open: false, message: 'Artifact changes are temporarily paused. Viewing remains available. Please retry later.' } : { open: true }`,
evaluated per call so a flag can change without a restart.

**As built (PR 3).** `check` receives `{ op, principal? }` so a host can pause only some operations, and a closed state may
carry `retryAfterSeconds`, which becomes `Retry-After` (default 30) and `retryAfterSeconds` in the MCP error. Comment
writes are gated only when the host passes `gateComments: true`, so by default they stay open. The gate runs after
authentication, so an unauthenticated caller never learns the pause state; the capability and data write routes and
`redeemUpload` are gated too. Anything other than exactly `{ open: true }` counts as closed. See `docs/write-gate.md`.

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

`failure` may throw because a host registry may convert its own thrown error type into wire errors; returning a
`ToolResult` alone would not reach that layer. `describe` is what hosts do by hand today (append host sentences to
`artifact_publish` and `artifact_share` descriptions) and lets a host keep its own page-contract paragraph and remove
`capabilities`/`contract` from the publish schema when it serves none (a store whose `keepsRuntimeDeclaration` is false
refuses a stray one anyway, `artifacts.ts:188`).

The kit also already **knows** several facts it throws away, and hosts report them. Added to the use cases'
returns and to the default payloads (additive keys, so no default shape loses anything): `created` (a share call that
minted a token; `shareArtifact` has it implicitly at `:244`), `revoked` (unshare removed a token), `bytes` (size of the
current version), `total` (from `listVisible`). `viewerUrl` is an alias of `url` in the default payload; `mine` and
`shared` are host decorations (`mine = principal.id === meta.owner`, `shared = Boolean(shareUrl)`), computed in
`success` from `meta`.

### 8. Owner metadata

```ts
interface Principal { readonly id: string; readonly label?: string; readonly org?: string }   // additive
interface ArtifactMeta { readonly ownerOrg?: string }                                           // additive
interface StoreCapabilities { readonly keepsOwnerOrg?: boolean }                                // like keepsRuntimeDeclaration
```

`publishArtifact` takes `ownerOrg` from the principal; a store that does not keep it says so and the use case drops
it rather than failing (an org is advisory, unlike a capability declaration, which `assertStoreKeepsDeclaration`
refuses to lose). The kit never reads `ownerOrg` to authorize; hosts do, in their `ArtifactPolicy`. A host's own owner-organisation field is exactly this.

### 9. Store: hosts use the kit's Postgres adapter, so no store-token port

A host that keeps artifacts in a store with an etag-style primitive could be accommodated by an optional concurrency
token (`getWithToken`, `expectToken`, a `conditionalToken` capability). **Decision: not built.** The kit's contract is
`expectVersion`; in the Postgres adapter it is one conditional `UPDATE` (`docs/integrate-existing-mcp-server.md`), and an
adapter built per invocation can already carry a token privately through `putWithBodies`. Hosts that need a guarantee
use the Postgres adapter. Moving existing data onto it (schema, an idempotent import that copies ids and share tokens
verbatim and sets `visibility` and `ownerOrg` explicitly, then reads through to the new store and retires the old one when the host chooses) is host
work; the kit supplies the schema and keeps 22-char ids and existing share links valid (`artifact.ts:25`). A host whose
database already has tables named like the kit's (`artifact_meta`, `comment`, ...) with other columns installs the adapter
in a schema of its own, `createPostgresAdapter(pool, { schema })`, which qualifies every table and function
(`docs/native-stores.md`); the default layout is unchanged.

## Consequences

- A host that sets none of these gets today's kit. Existing mounts are unaffected; the one behavioural addition,
  capability redaction of `shareUrl`, cannot change what an owner-only mount returns.
- A host can mount `createArtifactTools` with a fixed config object and delete its hand-written tools, keeping its own
  validator, hasher and store as **adapters** behind ports, which is where they belong.
- Hosts that wrap the tools today can delete the wrapping in favour of `urls`, `responses` and `describe`.
- `ArtifactPolicy` is the single place where "who may" is decided for tools. ADR 0013 reuses it for guests rather
  than adding a second authorization path.
- The kit grows surface that only some hosts use. The mitigation is the same as ADR 0010's: everything is optional,
  documented in one table (`docs/agent-allowances.md`), and covered by a test that asserts the **default** payloads are
  unchanged byte for byte (golden fixtures per tool).
- **Unknowns.** (a) Whether a host's agents and prompts depend on exact tool descriptions or result keys: host-specific;
  a contract test that records `tools/list` and a golden result per tool, and fails outside an allow-list, answers it.
  (b) `listVisible` over a store with thousands of artifacts: the store must bound it; untested at scale. (c) The kit
  store's `list` order is adapter-defined; `listVisible` must specify its order (newest change first).

## Alternatives considered

- **Keep the host's tools and share only the use cases.** Which is what `docs/integrate-existing-mcp-server.md` proposed
  ("tool handlers stay"). It leaves two tool surfaces to keep in sync and is the state we are leaving.
- **A host subclass or override map per tool.** Maximum flexibility, but every override re-implements the rules the kit
  exists to own (version guard, owner check, validation). Ports at the *decision* points keep the rules in one place.
- **One mega `HostConfig` object.** Rejected: small named ports are separately testable and separately releasable,
  which is what the PR order below relies on, and it matches how the kit already grows (`deps.caps.*`, one optional
  port at a time).
- **Ship a parser-based validator and a node-only password KDF in the kit.** The kit has no runtime dependencies
  (`package.json`) and a node-only KDF cannot be the default where the kit runs on Workers (`share-password.ts:11-15`).
  Hosts supply them; an optional node-only hasher subpath is cheap and can come later.
- **Make read scope a boolean (`readScope: 'team'`) or default everything to team-readable.** It would work for one
  host and fail for the next, and it makes a private draft impossible. A per-artifact `visibility` plus a policy
  function covers org-scoped hosts and ADR 0013's guests. A policy function is the same code with room.

## Implementation notes

Order of PRs, each independently releasable as a minor, each with golden tests proving default output unchanged. Sizes
are rough diff sizes (S under 150 lines, M under 500, L over).

1. **Tool selection** (`only`, `except`, `hideUnwired`, `TOOL_GROUPS`; `call()` refuses unlisted). S.
2. **UrlBuilder, `describe`, `ToolResponses`, additive result fields** (`created`, `revoked`, `bytes`, `viewerUrl`),
   `Principal.org`/`ArtifactMeta.ownerOrg`/`keepsOwnerOrg`. M. After this alone a host can drop its wrapping.
3. **WriteGate and `unavailable`** (tools, REST handler; the redeem hook lands with ADR 0012 PR 4). S.
4. **SharePasswordHasher.** S. The built-in PBKDF2 moves behind the interface unchanged; a test pins the stored format.
5. **PagePolicy, `notes`, `updateArtifactDetailed`.** M. `Artifact.create/update` take an injected `validate`.
   *Built:* a host validator replaces the kit's but the kit still measures the size and enforces `limits.maxBytes`; a hook
   that throws a non-`DomainError`, or returns a malformed result, refuses the page (`invalid`, generic wording); the built-in
   normalizer emits one note, `wrapped_fragment` (a wrap always adds the doctype, so a second note would say the same thing);
   edits are validated after they are applied and never normalized.
6. **ArtifactPolicy**: tool-to-action table, `authorised` through `review.ts`/`search.ts`/`listArtifacts`,
   `ArtifactMeta.visibility`, `artifact_visibility`, `ArtifactStore.listVisible` (memory and Postgres), `mine`, `shareUrl`
   redaction, `visibilityPolicy`. L, the riskiest, and the one that makes team read possible. A test iterates every tool and asserts the default
   policy returns the same code as before.
   *Built:* the kit asks the policy about `read` and `comment` only, for an artifact someone else owns; the owner is never
   asked, and `write`/`manage` stay owner-only in the aggregate (`ArtifactAction` names them for `allowed` and for later).
   `authorised` went through the review family, single-artifact search and `artifact_state_get`/`_list`; multi-artifact
   search takes a `visible` scope and ignores a host `SearchIndex` (keyed by owner). Team artifacts with no `ownerOrg`
   admit any caller of any organisation (the host's `isTeamMember` still decides); one with `ownerOrg` admits only that
   organisation, in the policy and in `listVisible` alike. `visibility` stores only `team` (private is absence).
   `artifact_visibility` is listed only when `only` names it. Every listed artifact is re-checked against the policy
   (across the first 500 matches, before the page is cut and the total counted) before `artifact_list` returns it. See `docs/visibility.md`.
7. ~~Store concurrency token~~ **Dropped** (section 9).
8. **Host adoption.** A host builds the config above, runs a contract test that records its current `tools/list` and a
   golden result per tool, and compares both surfaces. How it stages the switch, how long it keeps its own tools
   alongside the kit's, and when it deletes them are the host's policy; the kit prescribes no waiting period.
   Store migration, if any, is the host's (section 9).
