# ADR 0007 — A capability runtime, so an artifact page written for Claude runs here

**Status:** accepted; steps 1-3 and the Postgres/Supabase part of step 5 implemented, including every capability in the target contract (Tier 1, Tier 2 `assets` and `files`, Tier 3 `room`, `sample`, `mcp`, `dictation`) and serve-time delivery (see Amendments) · **Date:** 2026-12-04

## Context

ADR 0003 gave a page `artifactkit.storage`, the same shape as Anthropic's `window.storage`. That is a
key/value store. Claude's published-artifact runtime is much larger. A page reaches it through one
door, `claude.use(name)`, which resolves a frozen namespace or `null` when the view cannot run it:

| capability | what the page gets |
|---|---|
| `db` | documents and collections, `where`/`orderBy`/`limit`, live `onSnapshot`, per-path read/write rules, per-person private paths, `if_version` writes |
| `user` | who is viewing: `id()`, `me()`, `profiles(ids)`, `search()`, `isOwner()`, `canEdit()`, `can(name)` |
| `artifact` (`self`) | the page republishes itself from its own state; every open view reloads to the winner; a stale write is `conflict` |
| `comments` | open the shell's composer, anchor to an element or range, custom anchors |
| `assets` | upload and serve files (20 MiB, SVG sanitized), `/_blob/<id>` urls, usage meter |
| `files` | read a project's files as the viewer: `list`, `read(range)`, `download`, `asSampleTools` |
| `downloads` | offer a generated file; the viewer confirms |
| `permissions` | built in: `state`, `request`, `manage` over consent per capability |
| `room` | realtime emit, presence, topic ACLs, named rooms |
| `sample` | ask a model from the page, streaming, page-supplied tools |
| `mcp` | call tools on servers the page declared, `watchTool`, cache, per-error-code semantics |
| `dictation` | speech to text into the page |

A publisher declares the set (`capabilities: {name: config}`) and may pin a runtime contract version.
Omitting `capabilities` on a republish carries the stored set forward; `{}` clears it; a non-empty
object is the full set. Access is graded: `view` < `interact` < `admin` < `owner`.

Existing pages are written against this runtime and we want to run them on our own host without
rewriting them (an application-queue page is the first: it uses `db` and `user`). artifactkit has none of
the above beyond storage, and it has only three kinds of reader: the owner, a short-lived staff view,
and an anonymous share link.

## Decision

### 1. The page stays network-less; the chrome stays the only broker

Nothing in ADR 0003 changes. Every capability is a request the page posts to the viewer chrome
(`event.source === window.parent` plus the install-time token), and the chrome calls the host API with
the viewer's session. The page never learns a URL or a credential. What changes is that there is **one
channel** for all capabilities, not one per feature:

```
page  --{channel:'artifactkit.cap', cap, op, args, id, token}-->  chrome  -->  /api/v1/artifacts/{id}/cap/{cap}
page  <--{ok, result | error{code,message}}----------------------  chrome  <--  host
page  <--{event: sub, topic, data}  (snapshots, room, watchTool, dictation partials)
```

`artifactkit.storage` stays, as a thin alias over the same channel, so nothing published today breaks.

### 2. `claude.use`, as a compatibility shim in the page and a registry in the kit

- **Page side** (`artifactkit/browser/compat`): installs `window.claude = { use }`. `use(name)`
  resolves a frozen namespace when the capability is declared, granted and served; otherwise `null`
  (indistinguishable by design, as in Claude). It also installs `window.storage` as an alias of
  `artifactkit.storage`.
- **Kit side** (`src/domain/capability/`): a registry of capability descriptors
  `{name, aliases, configSchema, minLevel, writerOnly}`. Publish validates `capabilities` against it and
  refuses an unknown name or a bad config in words an agent can act on. The set and a `contract` pin
  are stored in artifact metadata and carried forward on update with the same three gestures
  (omit, `{}`, full set).
- **Contract version:** the kit names the Claude contract it targets (`claude-0.2.75`). The shipped
  `.d.ts` files for that contract are used as an **out-of-tree typecheck fixture** (not vendored; see
  Consequences), so parity is tested, not asserted.

### 3. Access levels and grants

Four levels, ordered: `view` < `interact` < `admin` < `owner`.

| level | who |
|---|---|
| `owner` | the artifact's owner |
| `admin` | an editor granted by the owner |
| `interact` | a contributor: signed-in, may write where rules allow |
| `view` | a viewer; also every share-link visitor |

- A `Grant` is `(artifactId, subject, level)` where subject is a principal id, an email, or `link`.
  New port **`GrantStore`** (memory, fs, postgres, supabase adapters; same conformance suite).
- A share link carries a level, capped at `view` unless the owner raises it and the host can identify
  the visitor. An anonymous visitor never gets `interact`: writes need a principal.
- Identity stays outside the kit. New port **`PrincipalDirectory`**: `resolve(session) → Principal`,
  `profiles(ids)`, `search(q, scope)`. A principal is `{id, guest}`; names and emails are returned only
  for the scopes the page declared (`profile`, `email`). a host can supply a Supabase-backed directory.
- Every capability call is checked against the viewer's level *and* the capability's declared minimum
  (for example `assets` and `artifact.publish` are writer-only: `admin` and up). `claude.use` returns
  `null` for a capability the viewer's level cannot run.
- `as_level` on the agent tools (below) narrows, never raises, so an owner can test what a viewer sees.

### 4. `db`: a document layer over a new `DocStore` port

- **Model:** paths alternate collection/document (even segment count = document). A document is a JSON
  object with a `version`. `set` replaces, `update` merges (with `{__delete__: true}`), `delete`,
  `batch` up to 50 atomically where the store can. `if_version` pins a write to the version read; a
  stale pin fails with the current version.
- **Queries:** `where` (up to 10 clauses; `==, !=, <, <=, >, >=, in, not-in, array-contains`),
  `orderBy`, `limit`, cursor. Evaluated by the store when it can (Postgres, Supabase), else by the
  application layer over a scan, bounded by a per-collection document cap that the adapter declares.
- **Rules:** `db: {rules: [{path, read, write}]}` with `{self}` binding to the viewer's id; the
  default is signed-in viewers read, `interact` and up write. `data/users/<id>/` is private to that
  viewer **even from the owner**; the segment `me` resolves to the caller. A prefix rule must set both
  `read` and `write`.
- **Port `DocStore`** declares capabilities like `ArtifactStore` does: `nativeQuery`,
  `atomicBatch`, `atomicConditionalWrite`, `maxDocsPerCollection`. A **state-backed adapter**
  (`docStoreOverState`) implements it on any existing `StateStore` by encoding a document as the key
  `db:<path>`, so memory, fs and KV work on day one with their limits stated. Postgres and Supabase
  get native adapters (a `documents` table: artifact, path, parent, data jsonb, version, updated_at)
  in a later slice.
- **Live updates:** every write appends an outbox event `artifact.data.changed {path, version}` (never
  the value, matching ADR 0003). The chrome subscribes through the activity cursor, re-reads what
  changed, and pushes snapshots to the page. `onSnapshot` therefore needs no websocket; SSE is the
  transport upgrade the ADR already names.
- **Agents:** a new MCP tool **`artifact_data`** mirrors Claude's `ArtifactData` (`get, list, query,
  set, update, str_replace, delete, batch`, `if_version`, `as_level`, `out_dir`), and a REST surface
  `/api/v1/artifacts/{id}/data/...`. `artifact_state_*` stays for raw keys.

### 5. `user`, `artifact`, `comments`, `permissions`, `downloads`

- **`user`:** thin provider over `PrincipalDirectory` and the viewer's level. `isOwner()`, `canEdit()`
  (`admin`+) and `can(name)` need no declaration; `id()`, `me()`, `profiles`, `search` do.
- **`artifact`:** `publish(html)` calls `updateArtifact` with the version the view loaded; a stale
  version is `conflict` and every open view reloads to the winner (an activity event). Writer-only. The
  document shape normalization Claude requires of a self-publishing page is a publish-time check.
- **`comments`:** exposes the existing anchor/thread store through the capability door
  (`openComposer`, `anchorFor`, `customAnchors`), `composer_only` as the no-consent grant.
- **`permissions`:** chrome-owned consent record per `(viewer, artifact, capability)`: `state`,
  `request` (one batched dialog), `manage`. A "no" is final for the page load.
- **`downloads`:** pure chrome. `save({filename, data})` shows a confirmation; filename is sanitized,
  size capped, never silent.

### 6. `assets` and `files` (Tier 2)

- **`assets`:** new port **`AssetStore`** (put, get, list, delete, usage) keyed
  `<artifactId>/<assetId>`, 20 MiB per asset and a per-artifact quota, with an allowlist of content
  types, SVG sanitized on upload and served only through `<img>`/CSS-safe headers, and orphan pruning
  against `db` references. Writer-only. The artifacts host serves `/_blob/<id>` under the page's CSP,
  authorized by the same view or share token. A declaring page is never public.
- **`files`:** read-only access to files **as the viewer**, as a port, not a feature. New port
  **`FileSource`**: `list({path, recursive, cursor})`, `read(path, {offset, length}) → {bytes, size,
  revision}`, `download(path)`. A page declares `files: {source: "<name>"}` naming a source the host
  has registered, and the host authorizes the *viewer* against that source through a
  **`FileAuthorizer`** (for example "is a member of project X"). An unauthorized viewer gets
  `not_found`, never a prompt; publishing an artifact that declares a source requires the publisher to
  hold access to it. Reference adapters: **local directory** (rooted and jailed, symlink-safe,
  deny-list for secrets and executables, size caps) and **git** (read-only at a ref). S3 and a
  GitHub-API source are the same port. `asSampleTools()` returns `sample` list/read tools over the same
  source. Nothing here lets the page name a path outside the source root, and file contents are never
  copied into the artifact's data unless the page does it on purpose.

### 7. `room`, `sample`, `mcp`, `dictation` (Tier 3, each behind a port)

- **`room`:** port **`RoomHub`** (emit, on, presence, join, leave) with an in-process adapter (SSE
  through the chrome) and room for a Durable Object or Postgres/Supabase Realtime adapter. Nothing
  persists; topic ACLs are level-gated (`admin` by default, openable to `interact`, never `view`).
- **`sample`:** port **`Sampler`**: `complete(messages, {tools, modelTier, signal, onText})`. Adapter:
  Anthropic Messages API with a host-held key, per-viewer consent and rate limits. Page-supplied tools
  execute in the page; the chrome relays call and result. This is the one capability that cannot work
  without an external model, so the registry reports it unavailable when no `Sampler` is configured.
- **`mcp`:** port **`ToolGateway`**: the host registers named MCP servers, the page's manifest is an
  allowlist `{server, tools[]}` enforced on every call, and results carry cache metadata for
  `watchTool`. **Difference from Claude, stated plainly:** Claude calls connectors with the *viewer's*
  credentials. v1 here uses host-held credentials for servers the owner declared, so it is
  owner-scoped; per-viewer OAuth is a later slice. A page that declares `mcp` is never public.
- **`dictation`:** chrome only (Web Speech or a host-provided recognizer); permission-gated; absent in
  environments that cannot offer it.

### 8. Publishing surface

- `artifact_publish` and `artifact_update` gain `capabilities`, `contract` and (later) a `files` map
  for multi-file pages. The one-file, 512 KB default stays the contract unless a deployment raises it.
- **Ingest without pasting HTML into a tool call:** the CLI (`artifactkit publish <file>`) and a REST
  upload with a short-lived ticket, so large pages and data seeds do not have to travel through an
  agent's context. The MCP tools keep the inline form.
- **Packaging:** each capability is a subpath export (`artifactkit/capabilities/db`, `.../assets`,
  `.../files`, ...) so a deployment installs only what it wires.

## Order of work

1. **Foundation:** ADR, `capability` and `level` domain, `GrantStore`, `PrincipalDirectory`, the one
   channel and host/bridge, `claude.use` shim, contract pin, `capabilities` on publish/update.
2. **Tier 1:** `user`, `db` + `DocStore` + state-backed adapter + `artifact_data`, `artifact`,
   `permissions`, `downloads`, `comments`. Acceptance test: the application-queue page runs unchanged.
3. **Tier 2:** `assets` + `AssetStore`, `files` + `FileSource` (local, git).
4. **Tier 3:** `room`, `sample`, `mcp`, `dictation`.
5. **Native stores** for Postgres and Supabase (`documents`, `grants`, `assets`), then upgrade
   existing hosts to the new pin.

Each step lands with its tests (domain rule, adapter in the conformance list, MCP case) and its
declared limits; none changes a page-contract policy.

## Alternatives considered

- **Give pages network access and let them call the API.** Rejected again for the reasons in ADR 0003.
- **Reimplement a general database (Firestore wire compatibility).** Rejected: the goal is the
  `claude.use('db')` surface a page sees, not a drop-in backend.
- **One package per capability.** Rejected for now: subpath exports give the same install story
  without a monorepo.
- **Skip `files`, `sample` and `mcp` as "Claude-only".** Rejected: each is an extension seam with a
  stated difference, so we ship the port and one honest adapter instead of a hole in the contract.

## Consequences

- A page written for Claude's runtime runs here for the capabilities we implement, and gets `null` for
  the rest, which is exactly the absence behaviour Claude pages already handle.
- The runtime is a moving target. We target one named contract, record it in metadata, and treat the
  upstream `.d.ts` files as a **typecheck fixture kept out of the repo** (license unclear); the
  behavioural tests are ours.
- `db` on the state-backed adapter is bounded (document count per collection, scan-based queries).
  That is declared, not hidden, and the native adapters lift it.
- Grants and principals add two ports a deployment must supply. The defaults (owner only; in-memory)
  keep today's single-owner deployments working unchanged.
- `mcp` is owner-scoped in v1 and says so; `sample` needs an external model; both are off unless wired.

## Amendments (2026-12-04, from implementing steps 1-3)

Where reality forced a change, or where the ADR left a gap, in the order they came up:

1. **Routes are unversioned, with a `/api/v1` alias.** The existing API lives at `/api/artifacts/...`, so the
   capability and data surfaces are `/api/artifacts/{id}/cap[/{cap}]` and `/api/artifacts/{id}/data/{path}`, and
   every route is also accepted under `/api/v1/`.
2. **`artifactkit.storage` is aliased on both sides, with its old wire kept.** The page-side `window.storage`
   and `artifactkit.storage` run over `cap: 'storage'`; the capability host also answers the original
   `artifactkit.storage` channel by routing it to the same provider, so the existing bridge and its tests are
   untouched rather than rewritten. `storage` is built in, not a declarable capability.
3. **Planned capabilities are refused at publish.** `assets`, `files`, `room`, `sample`, `mcp` and `dictation` are
   in the registry as `planned`; declaring one is an `invalid` with the reason, because a page that declared it
   would silently get `null`. They flip to `served` as each lands.
4. **Stores must say whether they keep the declaration.** `StoreCapabilities.keepsRuntimeDeclaration` (optional)
   is true for memory, filesystem and KV. Postgres and Supabase do not persist `capabilities`/`contract` yet, so
   publishing a declaration to them is refused as `unsupported` instead of dropping it. Their native adapters
   (step 5) lift this.
5. **`artifact` needs `admin` to resolve at all; `Artifact.update` gained `authorised`.** An `admin` grant is not
   the owner, so the aggregate's owner rule needed a way to be told the level check already happened. The flag is
   set only by the capability service after it checked the level; no other path sets it.
6. **`artifact.data.changed` carries `deleted?`.** The ADR's payload was `{path, version}`; a delete has no new
   version, so it reports version `0` with `deleted: true`. It still never carries a value.
7. **Two new domain error codes.** `quota_exceeded` (a cap is full) and `resource_exhausted` (a budget) map to
   HTTP 413 and 429 and to Claude's db codes of the same names.
8. **The page-side `db` follows Claude's page contract, not `ArtifactData`.** The page namespace is Firestore-shaped
   (refs, snapshots, `acquire`); `if_version`, `str_replace` and `batch` belong to the agent-side surface
   (`artifact_data`, REST). The ADR listed `if_version` under the page's `db`; the published typings do not have it
   there, so the page gets `acquire` for coordination instead.
9. **`db` limits on the state-backed adapter are tighter than the path grammar.** An encoded path must fit 240
   characters (the state key cap), so very long ids are refused by this adapter though the grammar allows 1,000
   bytes. Batches are planned first (a bad operation applies nothing) but are not atomic on this store, and a
   conditional delete is read-compare-remove. All of it is declared in `DocStoreCapabilities` and `docs/capabilities.md`.
10. **Snapshots re-read; they do not push values.** The chrome watches the activity cursor and re-runs the query
    when `artifact.data.changed` names a path under it. Delivery latency is the poll interval, and
    `hasPendingWrites` / `fromCache` are always false.
11. **Not in this pass, stated so it is not mistaken for done:** the compat bundle is not injected by the serving
    handler (the package exports the source for an embedder to bundle), HTML fragments are not accepted as pages
    (Claude wraps them; the page contract is unchanged), and `GrantStore`/`DocStore` have memory and filesystem
    adapters only.

### Amendments (2026-12-04, serve agent: publishing and delivery gaps)

12. **The shim is injected at serve time, with no CSP change.** The brief asked for a nonce or hash. The contract's
    `script-src` already carries `'unsafe-inline'`, and a nonce or hash in the same directive makes browsers ignore
    it, which would break every author's own inline script. So the served page gets the shim as an inline script and
    the policy is byte for byte the one built from `Limits`; `allowShimInCsp` adds the shim's `sha256` only for a policy
    that lacks `'unsafe-inline'`. The shim is a committed build of `compat-entry.ts` (esbuild, `npm run build:shim`),
    with a test that fails when it is stale.
13. **Unframed pages get a null runtime at once.** A raw share link has no chrome to answer, so the entry installs
    `claude.use` as `() => Promise.resolve(null)` instead of waiting out the bridge's 10 s timeout.
14. **Fragments are wrapped on request, never implicitly.** `normalizeFragment` and a `normalize` flag on publish/update
    (REST, MCP, tickets, CLI `--normalize`); `validatePage` is unchanged. The skeleton's reset CSS is ours: the
    published typings describe the skeleton's shape but not its exact text.
15. **Upload tickets bind their scope in a ledger.** `ut1.<id>.<scope>.<exp>.<sig>` is signed by the `TokenSigner`, and
    everything the ticket may do is fixed at mint in a new `UploadTicketLedger` port (`take` is atomic and single use).
    Without a ledger the mint is `unsupported`; the memory ledger is single-process.

### Amendments (2026-12-04, Tier 2 agent: `assets` and `files`)

16. **`/_blob/<id>` is authorised by a token in the query, not by ambient credentials.** The ADR said "the same view or
    share token". An `<img>` cannot send a header and a sandboxed frame's cookies do not cross sites reliably, so the `url` that
    `upload`/`list` return is `/_blob/<id>?b=<token>`, a signed, expiring (24 h), artifact-scoped token (`blob1.<artifact>.<exp>`);
    the page's own `t` view token is accepted too. There is no share-token path, because a declaring page is never public (below).
    **Difference from Claude:** the bare root-relative `/_blob/<id>` does not resolve by itself; a page rebuilding it from a stored id
    appends the `t` it was loaded with.
17. **View tokens now check their `v1` prefix.** `verifyViewToken` ignored the first payload segment, so any signed
    `<anything>.<id>.<exp>` string (the new blob token) would have parsed as a page view token. The prefix is now required.
18. **A declaring page is never public is a rule of the aggregate, both ways.** `assets`, `files`, `mcp` and `sample` forbid a share
    link (`domain/capability/visibility.ts`); `Artifact.share` refuses an artifact that declares one and `Artifact.update` refuses to
    declare one on an artifact that has a link, so the order of the two gestures cannot get around it. `db` stays shareable.
19. **The page's CSP gains `'self'` when it declares `assets`; `connect-src` does not move.** `img-src`, `media-src`, `font-src`,
    `style-src` and `script-src` allow `'self'` for such a page. Consequence, stated: a page cannot `fetch()` its own CSV from an asset
    url (Claude can). A kit extension `assets.read(ref)` returns the bytes through the chrome instead. Nothing in the contract is
    removed by it.
20. **Bytes cross the JSON route as base64 in one call; there is no chunked protocol.** The page posts an `ArrayBuffer` to the chrome by
    structured clone, the chrome base64s it (about 27 MiB for 20 MiB, length-checked before decoding). `CapBridge.call` gained an optional
    per-call `timeoutMs` so an upload or a download is not held to the 10 s that suits a lookup.
21. **`files.download` is a preflight plus chrome-driven range reads.** The port's `download(path)` returns `{name, size, revision}` after the
    download rules (no programs, 512 MiB); the chrome shows the confirmation, reads through `read` ranges (aborting with `changed` if the
    `revision` moves) and saves through the same `confirm`/`save` as `downloads`. The page never sees bytes.
22. **`files` config accepts Claude's `project` as an alias of `source`**, stored as `source`. The publish-time check also requires the
    source to be registered and the host to have a registry at all (`unsupported`), and asks the authorizer with the publisher's level
    (`owner` at creation, `admin` for an editor republishing a changed declaration).
23. **Secrets are hidden everywhere, programs only from download.** The deny-list (`.env*`, `.git`, keys, `*.pem` ...) applies to list, read and
    download for every adapter and to the resolved path of a link; programs (extension, mode bit, magic bytes) are refused from `download`
    only, so a script's text can still be read. Heuristic by design; the root and the authorizer are the boundary.
24. **Two new activity events and webhook kinds**, `artifact.asset.uploaded` and `artifact.asset.deleted` (ids, type and size, never bytes).
25. **Not in this pass:** a REST or MCP surface for agents to upload assets; Postgres/Supabase `AssetStore`; per-viewer consent prompts for
    `files`; a rate limiter on `files` (the assets module takes an optional `limiter`).
### Amendments (2026-12-04, Tier 3 agent: `room`, `sample`, `mcp`, `dictation`)

26. **`room` is a long poll, not a socket or SSE.** The hub delivers by cursor: the chrome long-polls
    `POST …/cap/room` (`poll`, held up to 25 s and woken the moment a message lands) and pushes what arrives to the
    page. It needs no new route and works behind any host that can hold a request for a few seconds. The
    `RoomHub` port is six verbs plus `ownerOf`; a Durable Object or Redis hub implements the same. The in-process
    adapter is `crossInstance: false` and says so. Topic ACLs are the ADR's: `admin` by default, openable to
    `interact`, never `view`, judged on the viewer's current level on every call. `room`'s minimum level is `view`
    (a viewer receives and sets presence; they never send a topic), not `interact` as the placeholder said, and it
    requires a principal.
27. **`sample` is a run you start and poll.** The capability door is request/reply and the answer streams, so a call
    is `start` then `poll`, with `toolResult` (the chrome relaying the page's function result) and `cancel`; an idle
    watchdog cancels a run nobody polls, so a closed tab cannot keep spending the host's key. Consent and the cache
    live in the chrome provider (per viewer, per artifact, in memory), as the `.d.ts` describes; the server enforces
    level and budgets. Because the **host's** key pays (Claude spends the viewer's plan), `sample` needs `interact`
    and a principal, has a per-viewer budget (2 running, 3 waiting, 20 a minute), and `sample` and `dictation` read
    `prompt` in `permissions.state()` until decided. Run state is in process.
28. **`mcp` credentials are the host's, and the page is never public.** Stated plainly, as the ADR required: Claude
    uses the viewer's connector credentials; v1 here uses credentials the host holds for servers the owner declared.
    Consequences enforced in code: a per-server `level` (default `admin`, openable to `interact`) that this kit adds
    to the manifest entry `{server, tools[]}`; `use("mcp")` is `null` below `interact`; an artifact that declares
    `mcp` cannot be shared by link and one with a link cannot declare it (a `neverPublic` flag on the descriptor,
    enforced in the `Artifact` aggregate in both orders). No MCP SDK is a dependency, so the gateway is a small
    streamable-HTTP client. A one-shot `callTool` rides a short subscription instead of a request/reply because the
    channel gives a request 10 s and a tool can take longer.
29. **Module failures carry the page's own code in `detail.cap`.** The HTTP door knows seven domain codes but each
    capability has its own vocabulary (`not_permitted`, `needs_reauth`, `rate_limited`...). A module throws a
    `DomainError` whose domain code picks a best-fit status and whose `detail.cap = {code, retryable?, retryAfterMs?,
    server?, result?, text?}` is what the chrome relays. Upstream failures use `unsupported` (501) for lack of a
    502; the status is for a person reading a log, the page reads `detail.cap.code`.
30. **`dictation` is members only, and a chrome with no recognizer answers `available: false`.** The registry gains
    `requiresMember` (not anonymous, not a guest: "viewers outside the org are never offered it") and `neverPublic`.
    The page's `use("dictation")` probes the chrome and resolves `null` without a recognizer; the factory contract in
    `compat.ts` now allows a factory to resolve `null`, and a miss still has no stable identity. The default
    recognizer is the Web Speech API, which sends audio to the browser vendor, not to Anthropic.
31. **`room.sendToClaudeSession` and `comments.sendToClaude` are one decision:** there is no Claude session behind this
    view, so they reject `claude_unavailable` and `canSendToClaudeSession()` is `"off"`. No agent peers.
32. **Not done, stated so it is not mistaken for done:** `room` and `sample` state is per process (a shared hub and a
    run store are adapters, not yet written); `sample` does not downsize images or substitute tiers; `mcp` has no
    per-viewer OAuth, `host:` servers, file arguments or `approval_required`; the compat bundle is still not injected
    by the serving handler; Postgres and Supabase still refuse a declaration.
33. **Integration of the four branches (runtime agent, at merge): one never-public rule, one source of truth.** The Tier 2
    agent had `domain/capability/visibility.ts` with a hard-coded list (`assets`, `files`, `mcp`, `sample`) and a `forbidden`
    refusal; the Tier 3 agent had a `neverPublic` flag on the descriptor (set on `mcp` only, `sample` was missing) and an
    `invalid` refusal. They are now one rule: `neverPublic` on the registry descriptor, set on `assets`, `files`, `mcp` and
    `sample` (not on `db`, `room` or `dictation`), read by `visibility.ts`, enforced in the `Artifact` aggregate in both
    orders with code `forbidden`. The two sets of tests assert different phrases, so both messages carry "public link" and the
    share refusal says it "can never be shared by public link" and "a public share link is refused". Amendment 16's claim that
    `dictation` is `neverPublic` is superseded: `dictation` is withheld from guests by `requiresMember` and acts with no host
    credentials. The "not done" lists of 25 and 32 are stale after the merge: the shim is injected at serve
    time (12) and Postgres/Supabase persist the runtime declaration once the stores work is in (amendment 34 lifts amendment 4).

### Amendments (2026-12-04, stores agent: native Postgres and Supabase stores, step 5)

34. **Amendment 4 is lifted.** Postgres and Supabase now keep `capabilities` and `contract` (nullable columns on the
    artifact row) and declare `keepsRuntimeDeclaration: true`, so a declaring publish is no longer `unsupported` there.
    The refusal stays for any adapter that does not declare it. The Supabase adapter checks
    `artifactkit_schema_version()` before the first write that carries a declaration, because an older
    `artifactkit_put` would accept it and drop it; a caller that never sends the keys (older code) leaves a stored
    declaration alone.
35. **The native `GrantStore` and `DocStore` are SQL functions, not client-side SQL.** The ADR assumed a `documents`
    table the adapter queries. The injected Postgres pool has no transaction handle, so an atomic batch could not be
    built from separate queries, and the Supabase adapter may only call RPCs. Both stores are therefore the same set of
    functions (`src/adapters/sql/runtime-schema.ts`, rendered for each home) behind one store implementation
    (`src/adapters/sql/rpc-stores.ts`) that only calls `fn(args)`. No function takes SQL text; there is no dynamic SQL.
    The table is `artifact_document` (`artifactkit.artifact_document` on Supabase) with `parent`, `id`, `data jsonb`,
    `version`, `created_at`, `updated_at`, `updated_by`; a GIN `jsonb_path_ops` index over `data` answers a containment
    prefilter derived from equality clauses, instead of generated columns, because the queried fields are chosen by pages.
36. **`DocStore.query` has a stated result shape.** The application runs a query again over a store's result (after its
    per-document read filter), so a native result must be in evaluator order, one row beyond the page, and must start
    strictly after the cursor's sort tuple (ordered value or `missing`, then id). The cursor is a position, not a
    pointer to a row, so deleting, editing or un-matching its document between pages neither repeats nor skips
    rows, and ties on the ordered value resume by id. Written on the port.
37. **Pushdown is exact or it is not done.** Clauses whose SQL semantics differ from `domain/db/query.ts` (object values:
    jsonb ignores key order; UTF-16 versus code-point order for characters from U+E000 up; ordering by arrays or
    objects) are left to the evaluator: the adapter returns every document that can still match, bounded by
    `maxDocsPerCollection` (default 50,000 for native stores), and the application finishes. Property tests against
    random documents and cursor chains hold the SQL path to the evaluator.
38. **`DocStore.countIn` (optional) added**, and `application/db.ts` uses it for the per-collection room check, so a
    create no longer reads a whole collection to count it.
39. **Declared differences on the native stores:** object key order is not preserved; U+0000 and unpaired surrogates
    in a document are refused; a batch is capped at 200 writes per call (the application caps it at 50).
40. **Still open:** `AssetStore` has no native adapter (its port is being written separately). Operator guide, upgrade
    and rollback: `docs/native-stores.md`.

### Amendments (2026-12-04, reconcile with collaboration, ADR 0006)

41. **This ADR is number 0007.** It was drafted as 0005; upstream PR #5 proposes `0005-identity-and-console.md` and
    main already has `0006-access-roles-and-levels.md`, so it was renumbered with `git mv` and every cross-reference
    updated (the two frozen schema fixtures under `tests/fixtures` keep their original comment, which is why they say
    "ADR 0005 step 5").
42. **`Artifact.update` has two non-owner routes, one rule.** `authorised` (an `admin` capability grant, amendment 5) and
    `editorAuthorized` (a collaboration editor, now derived through `levelFor`) both skip the owner rule; both are set only
    by the application layer. A collaboration editor counts as `admin` for the declaration-servability check on update.
43. **The level resolution has two sources.** An artifact with `AccessSettings` is judged by them for the link and named
    emails (plus per-person grants); one without is judged exactly as before. See ADR 0006.

