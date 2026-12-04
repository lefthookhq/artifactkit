# ADR 0005 — A capability runtime, so an artifact page written for Claude runs here

**Status:** proposed · **Date:** 2026-12-04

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

Left Hook now has pages written against this runtime that we want to run on our own host without
rewriting them (the Application Queue is the first: it uses `db` and `user`). artifactkit has none of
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
  for the scopes the page declared (`profile`, `email`). seanspeaks supplies a Supabase-backed directory.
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
   `permissions`, `downloads`, `comments`. Acceptance test: the Application Queue page runs unchanged.
3. **Tier 2:** `assets` + `AssetStore`, `files` + `FileSource` (local, git).
4. **Tier 3:** `room`, `sample`, `mcp`, `dictation`.
5. **Native stores** for Postgres and Supabase (`documents`, `grants`, `assets`), then upgrade
   seanspeaks.me to the new pin.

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
