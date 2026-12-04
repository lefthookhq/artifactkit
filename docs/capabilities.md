# Capabilities: running a page written for Claude's runtime

A page written for Claude's published-artifact runtime reaches everything through one door:

```js
const db = await claude.use('db');
if (!db) return renderWithoutDb();      // design for absence
db.collection('roles').onSnapshot(render);
```

artifactkit serves that door ([ADR 0005](adr/0005-capability-runtime.md)). The page is still network-less and
still talks only to the viewer chrome; what changed is that every capability rides **one** `postMessage`
channel (`artifactkit.cap`) and the kit has a registry that knows what each capability needs.

The contract targeted is `claude-0.2.75`, recorded in artifact metadata as the `contract` pin. Parity is
checked against Anthropic's published typings kept **out of this repo**:

```bash
ARTIFACTKIT_CONTRACT_DIR=/path/to/claude-contract/0.2.75 npm run check:contract
```

With the variable unset it prints `SKIPPED` and exits 0; it is not part of `npm test`, and a skip is not a pass.

## Levels

`view` < `interact` < `admin` < `owner`. The owner is the artifact's owner; a grant never produces `owner`.

| level | who | default `db` | other |
|---|---|---|---|
| `view` | viewer; every share-link visitor | reads (when signed in) | cannot write, whatever a rule says |
| `interact` | contributor | reads and writes shared documents | |
| `admin` | an editor the owner granted | same | runs `artifact.publish` |
| `owner` | the owner | everything | |

A **grant** is `(artifact, subject, level)` where the subject is a principal id, an email, or `link`. With no
grants an artifact has exactly one reader, its owner: a deployment that wires nothing is the single-owner
deployment it always was. A share link alone gives `view`; an anonymous visitor (no principal) never rises above
`view`, even if the owner raised the link, because a write needs someone to attribute it to.
`as_level` on the agent surfaces **narrows and never raises**.

Identity is a port, `PrincipalDirectory` (`resolve(session)`, `profiles(ids)`, `search(q, scopes, limit)`); the
kit never learns passwords or sessions. Grants are a port, `GrantStore`.

## Declaring capabilities

```jsonc
// artifact_publish / artifact_update / POST|PATCH /api/artifacts
{ "capabilities": { "user": { "scopes": ["profile"] }, "db": { "rules": [ … ] } }, "contract": "claude-0.2.75" }
```

| you send | result |
|---|---|
| nothing | the stored set carries forward |
| `{}` | the set is cleared |
| a non-empty object | **the full new set**, not a merge |

Names are checked against the registry and refused with a message an agent can act on: an unknown name ("did you
mean `db`?"), a capability that is part of Claude's contract but not served here yet (`room`, `sample`, `mcp`,
`dictation`: refused rather than silently resolving to `null`), a bad option, a malformed rule.
`self` is the former name of `artifact` and is stored as `artifact`. A page that declares anything is pinned to a
contract (default: ours).

`claude.use(name)` resolves a **frozen** namespace, or `null` when the capability is not declared, not granted at
this viewer's level, not served, or the chrome never answered (10 s). Those are indistinguishable by design. A
served capability's promise is memoised; a miss has no stable identity.

## What each capability is, and how it differs from Claude

### `user`

`isOwner`, `canEdit` (`admin` and up), `can(name)`, `id`, `me`, `profiles(ids)`, `search`, `name`, `avatarUrl`, `email`.
Works with no declaration at all (a null `id`). Scopes gate fields: none gives an id; `profile` adds names,
avatars and search; `email` adds addresses. Every read resolves and never rejects.

- `can("data.write")` follows the root `db` rule. `files.write`, `assets.write` and `people.add` are `false`
  (those capabilities or controls do not exist here); `null` only when there is no viewer.
- Avatars are generated initials-on-colour SVG data URLs unless the directory supplies one; colours are
  deterministic from the id.
- Differences: no 3,000-call search budget, and no "a newer `search()` resolves the older call" coalescing.

### `db`

Documents at slash-separated paths (even segments = document, odd = collection); `get`, `set`, `update` (merge;
`{__delete__: true}` removes a field), `delete`, `acquire` (cooperative lease), `where` (up to 10 clauses; `==, !=,
<, <=, >, >=, in, not-in, array-contains`) / `orderBy` / `limit` / cursor, and live `onSnapshot` with `docChanges()`.
Rules `[{path, read, write}]` with `{self}`; the default is signed-in read, `interact`-and-up write; `data/users/<id>`
is private even from the owner; the segment `me` resolves to the caller. A document the viewer cannot read is
`exists: false`; a write they cannot make is `invalid_argument`.

Backed by the `DocStore` port, which declares `{nativeQuery, atomicBatch, atomicConditionalWrite,
maxDocsPerCollection}`. The shipped adapter is `docStoreOverState(stateStore)` (memory and filesystem expose it as
`adapter.docs`), and its limits are real:

| limit | state-backed store | Claude |
|---|---|---|
| query | scans one collection | scans a collection |
| documents per collection | 1,000 (declared; `quota_exceeded` past it) | n/a |
| documents per artifact | 25,000 (enforced) | 25,000 |
| batch | up to 50, planned first, **not atomic**: a failure mid-way leaves earlier writes and says how many (`applied`) | n/a on the page |
| conditional put | as atomic as the state store's `putIfRev` (memory yes; filesystem within one process; KV throws `unsupported`) | n/a on the page |
| conditional delete | read-compare-remove, **not atomic** | n/a |
| path length | an encoded path must fit 240 characters (state key cap) | 1,000 bytes |
| reserved field | `__lease` (the `acquire` bookkeeping; stripped from reads) | |

Differences on the page: `onSnapshot` is fed by the activity cursor (default poll 2 s), not a realtime stream;
`hasPendingWrites` is always `false` and `fromCache` always `false` (no latency compensation); the per-viewer call
rate and "scans too many documents" budget are not modelled beyond the collection cap; at most 64 subscriptions per
view (the 65th is `resource_exhausted`).

Writes append `artifact.data.changed { path, version, deleted? }`, never the value; the chrome re-reads and pushes
snapshots, so a viewer learns only that something changed, and the re-read applies their access.

Agents: the `artifact_data` MCP tool (`get, list, query, set, update, str_replace, delete, batch`, `if_version`,
`as_level`, `out_dir`) and `GET|PUT|PATCH|DELETE /api/artifacts/{id}/data/{path}`, `POST …/data` (batch). They act
as the authenticated principal at that principal's level; `if_version` conflicts return the current version.

### `artifact` (alias `self`)

`publish(html)` runs `updateArtifact` against the version this view loaded (the chrome supplies it; the page cannot
forge a newer one). A stale view gets `conflict` carrying `live`; the winner's `artifact.updated` event is what the
activity watcher turns into `onNewVersion`, so every other open view reloads. Writers only (`admin` and up).
Differences: `edit`, `sync` and multi-file publish are not served; `edit`/`sync` reject `capability_removed`, a
file map rejects `invalid_content`. The page must still be one complete HTML document (see Known gaps).

### `permissions`

A consent record per (viewer, artifact, capability) in personal state. `state` never prompts; `request` asks once,
batched, for names at `prompt`, and a "no" is final for the page load; `manage` opens the chrome's panel or rejects
`unavailable`. Differences: by default every declared capability reads `granted` (none needs a standing grant); a
deployment can list `consentRequired` names so they read `prompt` until decided. Consent is UX, never enforcement.

### `downloads`

Chrome only. `save({filename, data})` sanitises the name, checks the allowlist (`gif png jpg jpeg webp mp4 webm txt
json md docx pptx epub csv ttf html svg pdf xlsx zip`), shows a confirmation with the **final** name and size, then
saves. Refusals use Claude's codes (`rejected_extension`, `declined`, `rate_limited`, `bad_request`, `too_large`).
Differences: 200 MiB cap; the answered-export form (`request`) is not served (`request_unknown`).

### `comments`

`openComposer`, `anchorFor`, `customAnchors` are answered by the chrome (it owns the DOM and the composer); the page
sends serialisable anchors (`{path, x, y}`). `create`, `reply`, `resolve` use the existing comment store.
`composer_only: true` is the no-consent grant: the page may open the composer but cannot write a comment itself.
Differences: `canSendToClaude` is `'off'`, `sendToClaude` rejects `claude_unavailable`, `delete` is not served,
custom anchors are minimal (`areas` is `false`), and anchors are selector paths, so they orphan under the existing
content-derived binding until the host maps them.

### `assets`

`upload(blob, {type?})` -> `{id, url, sizeBytes, contentType}`, `list()` -> `{assets, usage}`, `delete(ref)` -> `{deleted}`,
plus a kit extension `read(ref)` -> `{bytes, contentType, sizeBytes}`. Declare `assets: {}` (and `db`, to hold the ids).
**Writer-only**: `admin` and up resolve the namespace; a contributor or viewer gets `null` and still sees the images
(the blob route needs no capability). `user.can("assets.write")` follows the same rule.

| rule | value |
|---|---|
| types (closed, exact, no parameters) | png jpeg gif webp svg+xml, mp4 webm, pdf, woff2 woff ttf otf, text/csv text/markdown application/json text/plain text/css text/javascript |
| size | 20 MiB; CSS and JavaScript 16 MiB; SVG 2 MiB (measured after sanitising) |
| per artifact | 500 assets and 256 MiB by default (`createAssetsModule({maxFiles, maxBytes})`); `usage` reports both |
| text | must be UTF-8 (a BOM is fine; UTF-16/32 and legacy encodings are `invalid_request`); CSS/JS must not open with markup or carry control bytes |
| markup under a binary type | `unsupported_type`; markup is accepted only as `image/svg+xml` |
| ids | 32 lowercase hex characters, random, never derived from content |
| errors | the contract's codes: `invalid_request`, `too_large`, `unsupported_type`, `quota_or_state`, `rate_limited`, `not_granted`, ... (the kit's transport codes are mapped back through `detail.assetCode`) |

**SVG** is parsed and re-written through a strict allowlist, never filtered as text: scripts, event handlers, `<foreignObject>`,
`<style>`/`<link>`, animation elements, `<a>`, `<feImage>`, namespaced and unknown elements are dropped with their subtree;
`href`/`xlink:href` survive only as `#fragment`; `url()` must be a fragment; `style` attributes keep only presentation
properties with local references; DOCTYPE with an internal subset, undefined entities, unquoted attributes and a wrong root
or namespace refuse the file. `<image>` keeps its element but loses its `href`, so embedded raster data renders blank, as
in Claude. Style with attributes, not `<style>` blocks.

**Transfer.** The page reads the blob into an `ArrayBuffer` and posts it to the chrome by structured clone (no limit
beyond the type's cap, checked in the page first, then in the chrome, then on the server). The chrome sends it to the
host as base64 in one JSON call (about 27 MiB on the wire for 20 MiB, length-checked before decoding). Uploads and
downloads get a 120 s / 10 min wait instead of the 10 s default. There is no chunked protocol: a deployment behind a
body-size limit under ~28 MiB cannot take a full-size file and should say so in its own docs.

**Serving.** `GET /_blob/<id>` on the artifacts host. Authority is a token in the query, because an `<img>` cannot send
a header and a sandboxed frame's cookies do not cross sites reliably:

- `url` from `upload`/`list` is `/_blob/<id>?b=<token>`, a signed, expiring (24 h default), artifact-scoped token. It opens
  that artifact's assets only; it is not a page view token (and a view token never parses as one: the prefix is checked).
- A page that rebuilds `/_blob/<id>` from an id read out of `db` appends the `t` view token it was itself loaded with
  (`location.search`). **Difference from Claude:** the bare root-relative path `/_blob/<id>` does not resolve on its own here.
- Every failure is the same bare 404. The artifact must still declare `assets`.
- `Content-Type` is the recorded type with `nosniff`; every response carries `Content-Security-Policy: default-src 'none'; sandbox`
  so a file opened as a document has no script and no origin; SVG refuses `Sec-Fetch-Dest` document/frame/embed/object and
  `navigate` (an image only); text types are attachments; `ETag` is the id, `Cache-Control: private, max-age=300`, 304s,
  HEAD and a single `Range` (206/416) work; CORP `cross-origin` and `ACAO: *` because the sandboxed page is a foreign
  origin and fonts need CORS. A deleted asset is gone at once (a viewer's cache may show it for up to five minutes).
- The page's own CSP gains `'self'` on `img-src`, `media-src`, `font-src`, `style-src` and `script-src` when it declares
  `assets`. `connect-src` stays `'none'`, so **a page cannot `fetch()` its own CSV** (Claude can). That is what the `read`
  extension is for: the chrome fetches, the page gets the bytes. Stylesheet and script assets work as `<link>`/`<script src>`.
- Embedders must route `/_blob/*` to the artifact handler (it does so when `deps.caps.assets` is set).

**A declaring page is never public.** Declaring `assets`, `files`, `mcp` or `sample` makes the artifact internal: sharing
it by link is `forbidden`, and declaring one on an artifact that already has a link is refused until it is unshared. The
rule lives in the aggregate (`Artifact.share`, `Artifact.update`), so MCP, REST and the CLI all hit it.

**Events.** `artifact.asset.uploaded {assetId, contentType, bytes, by}` and `artifact.asset.deleted {assetId, by}` (webhook
kinds of the same names). Never a byte.

**Pruning.** `createAssetService(deps).prune(artifactId, by, {referenced, graceMs})` deletes assets older than `graceMs` (1 h
default) that are not in `referenced`; collect the set with `referencedAssetIds(document)` over your `db` documents. It is a
hook, not a job: the host decides when and which collections. A writer deletes with `delete`; deleting the artifact removes all.

Stores: `AssetStore` (`put`, `get`, `head`, `list`, `delete`, `usage`, `removeArtifact`), memory and filesystem adapters
(`adapter.assets`), Postgres/Supabase later. Quota check-and-put is serialised per artifact through `runtime.lock` when
there is one (`nodeRuntime` has an in-process lock); without a lock concurrent uploads can overshoot the quota slightly.
Not served: a REST/MCP surface for agents to upload (the page and the host's own code are the writers).

### `files`

`list({path, recursive, cursor})` -> `{entries, cursor?}` (500 per page), `read(path, {offset, length})` -> `{bytes, size, revision}`
(25 MiB per call, ranges), `download(path)` -> `{status: 'saved'}`, `asSampleTools()` -> `[list_project_files, read_project_file]`.
Declare `files: {source: "<name>"}`; Claude's `project` spelling is accepted and stored as `source`.

The host registers named sources and who may read each:

```ts
const files = createFileSourceRegistry({
  docs: { source: createLocalFileSource({ root: '/srv/project' }), authorizer: levelAuthorizer('interact') },
  repo: { source: createGitFileSource({ repo: '/srv/repo.git', ref: 'main', pin: false }), authorizer: principalAuthorizer(['u_ada']) },
});
const deps: Deps = { …, caps: { …, files } };           // and modules: [filesModule]
```

- **A viewer who may not read the source** gets `not_found` from every call (the namespace still resolves; the contract hides the
  files, not the capability). "No such source", "not allowed", "no such file" and "secret" are indistinguishable. Never a prompt.
- **Publishing** an artifact that declares a source requires the publisher to hold access (the authorizer is asked with the
  publisher and their level), the source to be registered, and the host to have a registry at all. A throwing authorizer is "no".
  The page never names a source on a call, so it cannot reach another one by changing a string.
- **Paths** are relative, `/`-separated, no `.`/`..`, no empty segment, no backslash, no NUL or control character, no drive
  letter, at most 1,024 bytes (255 per segment): `bad_request`. They are never percent-decoded or globbed.
- **Hidden everywhere** (omitted from listings, `not_found` on read and download): `.env*` (not `.env.example`), `.git`, `.ssh`,
  `.aws`, `.gnupg`, `.npmrc`, `.netrc`, `id_rsa`-style keys, `*.pem *.key *.p12 *.pfx *.jks *.keystore *.kdbx`, `terraform.tfstate`,
  credentials files, and any file whose first bytes are a PEM/OpenSSH private key. A heuristic seatbelt, not a scanner: the root and
  the authorizer are the real boundary.
- **Download** vets the file (`bad_request` for programs: `.exe .sh .js .py ...`, an executable mode bit, or magic bytes `MZ`/ELF/Mach-O/`#!`;
  `too_large` over 512 MiB), then the *chrome* shows the name and size, reads the bytes in ranges through `read` (watching the
  `revision`, `changed` if it moves), and saves through the same `confirm`/`save` the `downloads` provider uses. The page gets
  `{status: 'saved'}`, never bytes; one prompt at a time (`rate_limited`); a "no" is `declined`. Reading a script's text is allowed;
  saving it is not.
- **Differences from Claude:** no first-call consent prompt (`not_granted` is only the missing capability, never a viewer's choice);
  the source is a host-registered name, not a Claude Code project; `revision` of the local source is size+mtime+inode (not content),
  git's is the blob id; there is no rate limiter (wrap the provider or the authorizer for one).

Adapters (`artifactkit/adapters/files`), all read-only and all run through one conformance suite:

| adapter | boundary |
|---|---|
| `createLocalFileSource({root})` | `realpath` of root and of every request, must stay under the root (compared with a trailing separator); a link out of the root is `not_found` and omitted from listings; recursion never descends through a link; `O_NOFOLLOW` open plus an inode check; sockets, FIFOs and devices are skipped; the deny-list is applied to the requested **and** the resolved path. Residual: a directory swapped for a link between resolve and open is narrowed, not eliminated, so the root must not be writable by anyone the viewers do not trust; hard links look like files; listing scan cap 20,000 entries (`too_large`) |
| `createGitFileSource({repo, ref, pin})` | reads objects at a ref via the `git` CLI (`execFile`, no shell, clean env, no config, no filters/textconv, no checkout); the ref is validated and resolved with `--end-of-options`; a page path is never a pathspec (`<commit>:<dir>` tree-ish, files found by exact name); symlinks and submodules are omitted; blobs over 64 MiB are `too_large` to read |
| `createMemoryFileSource(files)` | the reference; tests and docs |

`createFileSourceRegistry`, `levelAuthorizer(min)` and `principalAuthorizer(ids)` are the reference registry and authorizers; both fail
closed for an anonymous visitor and there is deliberately no "allow everyone" helper. S3 or a GitHub-API source is the same port.
`asSampleTools()` returns plain descriptors; the `sample` capability that consumes them is a separate piece. `read_project_file` returns
text up to 12 KB per call with `nextOffset`, and an `error` for a binary file.

### `storage` (built in)

`window.storage` and `artifactkit.storage` are an alias over the same channel (`cap: 'storage'`); the host also
still answers the original `artifactkit.storage` messages.

## Wiring a deployment

```ts
const adapter = createMemoryAdapter();            // or createFsAdapter(root)
const deps: Deps = { …, caps: { grants: adapter.grants, docs: adapter.docs, directory } };
const api = createApiHandler({ deps, auth, capabilities: { consentRequired: [] } });
```

Tier 2 plugs in by module and by port: `caps: { …, assets: adapter.assets, files: createFileSourceRegistry({…}) }` and
`createApiHandler({ …, capabilities: { modules: [createAssetsModule({ maxFiles, maxBytes, limiter }), filesModule] } })`. In the chrome,
wrap the HTTP provider: `createAssetsProvider(inner)` and `createFilesProvider(inner, { confirm, save })` (the same `confirm`/`save` as
`createDownloadsProvider`). The artifact handler serves `/_blob/<id>` by itself when `caps.assets` is set.

`caps` is optional piece by piece: no `docs` means `db` is not served; no `directory` means the deployment's
`AuthPolicy` identifies callers (owner, or whoever the grants name); no `grants` means owner only. The application
layer never constructs adapters.

Chrome side (a page-embedding app), roughly forty lines: `fetchManifest`, `createHttpProvider(name, …)`,
`createDbProvider(inner, createActivityWatcher(…))`, `createCapabilityHost({ frame, providers, manifest })`, then
`window.addEventListener('message', host.onMessage)`. `scripts/demo-chrome.ts` is a working example.
Page side: bundle `@artifactkitdev/core/browser/compat` and call `installClaudeCompat()` before the page's script.

## Adding a capability

One module per capability so work merges cleanly: (1) set `status: 'served'` and its `validate` in
`src/domain/capability/registry.ts`; (2) write `src/application/capabilities/<name>.ts` and register it through
`createCapabilityService(deps, { modules })`; (3) if it streams or is chrome-only, a provider in
`src/browser/providers/<name>.ts`; (4) a factory in `src/browser/compat.ts` (`FACTORIES`); (5) a line in
`scripts/contract-fixture.ts`; (6) a port under `src/ports/<name>.ts` re-exported from `src/ports/index.ts`, with a
conformance entry for every adapter.

## Stores

| port | memory | fs | KV | postgres / supabase |
|---|---|---|---|---|
| `ArtifactStore` keeps `capabilities`/`contract` | yes | yes | yes | **no**: publishing a declaration is refused as `unsupported` |
| `GrantStore` | yes | yes | not yet | not yet |
| `DocStore` | state-backed | state-backed | state-backed (no conditional put) | not yet (native `documents` table is a later slice) |
| `PrincipalDirectory` | reference (tokens in config) | same | same | yours (seanspeaks.me supplies a Supabase-backed one) |
| `AssetStore` | yes (`adapter.assets`) | yes (`<root>/assets/<artifact>/<id>`) | not yet | not yet |
| `FileSource` | memory, local directory, git (`artifactkit/adapters/files`) | same | same | same (a source is not a store) |

## Known gaps

- **Fragment pages.** Claude publishes HTML fragments and wraps them. artifactkit's page contract is one complete
  document, so a fragment (like the Application Queue) must be wrapped by the publisher or ingest step. Not done
  here: the contract is not loosened.
- **Shim injection.** The served page needs the compat bundle before its own script. The package exports the source
  (`./browser/compat`); a literal that the serving handler injects (as it does for the comment picker) is a follow-up.
- Not served: `room`, `sample`, `mcp`, `dictation`.
- **Assets over a size-limited body.** A full 20 MiB upload is one ~27 MiB JSON request; there is no chunked protocol yet.
- **Bare `/_blob/<id>`.** Claude resolves it from every page; here it needs a token (see `assets`).
