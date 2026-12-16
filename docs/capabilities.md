# Capabilities: running a page written for Claude's runtime

A page written for Claude's published-artifact runtime reaches everything through one door:

```js
const db = await claude.use('db');
if (!db) return renderWithoutDb();      // design for absence
db.collection('roles').onSnapshot(render);
```

artifactkit serves that door ([ADR 0007](adr/0007-capability-runtime.md)). The page is still network-less and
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
| `view` | viewer and commenter; every share-link visitor | reads (when signed in) | cannot write, whatever a rule says |
| `interact` | contributor | reads and writes shared documents | |
| `admin` | editor | same | runs `artifact.publish` |
| `owner` | the owner | everything | |

### Collaboration roles map onto levels (ADR 0006)

An artifact whose owner saved collaboration access settings (`AccessSettings`: a link role, named-email grants)
is judged by them; one with none is judged by the owner and grants alone, as above.

| collaboration role | level | `comment` permission |
|---|---|---|
| owner | `owner` | yes |
| `editor` | `admin` | yes |
| `contributor` (new) | `interact` | yes |
| `commenter` | `view` | yes |
| `viewer` | `view` | only with `verifiedEmailComments` and a verified email |

`comment` is a permission, not a level: it is orthogonal to what a reader may change. The link role is a cap
and the visitor's identity lowers it: an anonymous visitor, or a signed-in one whose email the directory has not
verified (`Principal.email` absent), holds at most `view` and never comments, whatever the link is set to. A
verified visitor holds the highest of the link role and the grant naming their email, never a sum. A link or
email grant needs the artifact's live share link on the request (as `viaLink`), exactly as `accessFor` always
demanded; a per-person (principal id) grant, which settings cannot express, still counts without one.
`requireVerifiedEmail` denies everything to a visitor without a verified email.

The settings are the single source of truth for the link and emails. `grantStoreOverAccess(access, inner?)`
(`artifactkit/adapters/grants`) is the `GrantStore` read model of them: `list` projects the grants the settings
imply, writes for the link and emails are refused with a pointer to `setAccessSettings`, and principal grants
pass to `inner`. A legacy `artifact_grant` row for an email or the link is ignored while settings exist.
`setAccessSettings` refuses a link role above `viewer` when the deployment cannot identify visitors (no
`PrincipalDirectory`, and `Deps.verifiesVisitors` not set); `getAccessSettings` reports `canIdentifyVisitors`
so a sharing UI can stop offering those roles. Stored role values this build does not know read as `viewer`.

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
mean `db`?"), a bad option, a malformed rule or manifest. Every capability name in Claude's contract is served by this kit now
(`room`, `sample`, `mcp` and `dictation` need their ports wired, see Wiring a deployment; a name whose port is absent
is refused at publish as `unsupported`, not silently resolved to `null`).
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

- `can("comment")` is the collaboration `comment` permission (above); it is an addition to Claude's names, so a page
  asking an older host gets `null` and keeps its composer. The manifest route reports it as `comment` next to `level`.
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

The viewer checks the activity cursor every two seconds by default. When another viewer edits a subscribed document or collection, `onSnapshot` reads the current value with the viewer's credentials. A page can inspect `db.live` and show a Refresh control when the host has no activity cursor. Hosts upgrading from a custom polling interval keep that override until they remove it.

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
Writing (`create`, `reply`, `resolve`) also needs the `comment` permission (above): a plain viewer reads the
conversation and gets `forbidden` if it tries to add to it, unless the owner turned on verified-email comments.
An artifact with no access settings keeps the old rule: any signed-in viewer may comment.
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
### `room`

Everyone viewing the artifact right now: `emit(topic, data)` / `on(topic, handler)` for moments (never stored, never
replayed), `presence(patch)` / `peers()` / `onPeers(handler)` for people (one merged object per open document,
cleared when it leaves), `join(name)` for named rooms, `connected()` / `onConnection`. Declared as
`room: { topics: { reaction: "interact" } }`.

- **Who may send** is decided on the server on every call, from the viewer's *current* level: a topic is admin-only
  unless the declaration opens it to `interact` (at most 16 exact-match topics); it can never be opened to `view`
  (refused at publish). Presence is open to everyone in the room. Everyone receives everything.
- **Limits** (all enforced server-side, whatever the page checked): `data` 4 KiB of JSON, merged presence 4 KiB,
  nesting 8 deep, 64 keys or entries per level, emits plus presence about 40 a second with a burst of 80 (past it a
  moment is dropped, never queued), 16 rooms per page, 256 peers per room, 128 rooms per artifact, a 256-message
  inbox per peer (the oldest goes first). Topics are `^[a-z][a-z0-9_.-]{0,47}$` (no colon), room names
  `^[a-z0-9][a-z0-9_.-]{0,47}$`.
- **Identity:** `by` is the principal's id only when the page also declared `user`, else `null` (peers and `guest`
  only). `guest` is the directory's own statement. `isMe` / `sameTab` are computed per reader. A peer label belongs to
  one principal, checked on every call, so a leaked label is useless to anyone else.
- **Transport:** the chrome long-polls the hub through the same `POST /cap/room` the other capabilities use, and pushes
  what arrives to the page as events. That works behind any host that can hold one request open for a few seconds
  (Node, a container, a Worker fronting a Durable Object) and needs no new route; a send is heard one round trip
  later because a waiting poll is woken by the message. SSE would be a transport change inside the chrome provider;
  the `RoomHub` port does not change. The chrome keeps one peer label per open document, reconnects under the same
  label if the hub forgets it (idle reaping after 45 s without a poll, or a restart), re-joins named rooms, and the
  page re-asserts its presence on the `connected` edge.
- **Adapter:** `createInProcessRoomHub()` (`@artifactkitdev/core/adapters/room`). **In memory in one process:**
  `crossInstance: false`, so two server instances do not share rooms, and a restart empties them. Behind a load
  balancer, implement the six-verb `RoomHub` port (a Durable Object per artifact, Redis, Supabase Realtime); the
  conformance suite in `tests/room-hub.test.ts` is the bar.
- Wired by `caps.rooms`. Not wired: not served, `use("room")` is `null`. Anonymous link visitors cannot connect;
  guests can.
- Differences: `sendToClaudeSession` rejects `claude_unavailable` and `canSendToClaudeSession()` answers `"off"`
  (there is no Claude session behind this view); no agent peers (`kind` is always `"viewer"`); a new published version
  disconnects every view, but the hub is not told to empty the room (peers simply stop polling and are reaped);
  `onPeers` is delivered once per animation frame with the net change per handler, and `updatedAt` is the page's own
  clock when it saw a change.

### `sample`

`sample(input, options)`, `sample.json(input, options)`, `sample.limits()`: ask a model, stream the answer with
`onText({text, delta})`, cancel with `signal`, pass page functions as `tools`, pass `images` where declared
(`sample: { images: true }`). One rejected shape `{code, message, text?}`.

- **Needs a `Sampler`** (`caps.sampler`); without one, `use("sample")` is `null`. The reference adapter is
  `createAnthropicSampler({ apiKey, models: {quick, default, complex}, allowedModels?, fetch? })`
  (`@artifactkitdev/core/adapters/anthropic`). The key is the **host's**: it is read through a closure per request, goes
  into one header, and is not in any body, log, error message or value a page or the chrome can reach. Model ids are
  configuration, never code; a page may name one by id only if it is in `allowedModels`, otherwise its tier runs
  silently, as the contract says of an unavailable model. `requestExtras` lets the host add thinking or effort fields;
  `effort` has no portable meaning, so it is otherwise ignored.
- **The host's key pays**, so unlike Claude (the viewer's own plan) the floor is `interact` and above, signed in
  (a viewer or anonymous visitor gets `null`), and the server budgets per viewer: 2 runs at once, 3 waiting, 20 starts
  a minute (burst 6), past which a call is `rate_limited`. `sample: { concurrent, queued, perMinute, burst, idleMs }`
  on the capability service options tunes it. A run nobody polls for 60 s is cancelled, so a closed tab cannot keep
  spending the key.
- **Consent** is per viewer, asked once in a view by the chrome (`createSampleProvider(inner, { consent })`, and
  `consentFromPermissions(permissions, "sample")` ties it to the Permissions record); a no is final for the view and
  `sample` and `dictation` read `prompt` in `permissions.state()` until the viewer decides. Consent is UX; the level
  and budgets above are enforcement.
- **Cache** follows the `.d.ts` and lives in the chrome provider, per viewer and artifact, in memory (gone with the
  provider on sign-out): on by default for 5 minutes, keyed on the verb, every turn, tier, model, effort and the
  images' bytes; `false` stores and shares nothing; `{gcTime, refresh}`; tools are never stored (and `cache` with
  tools is `invalid_request`); only successes are stored, and a `json` reply that does not parse or was cut short is
  not. Identical calls in flight share one run.
- **Tools run in the page.** The model is shown name, description and schema; `execute` stays in the page and its
  result (a string or plain data, 32 KB) is relayed through the chrome and the server back to the model; a throw is
  an `Error: ...` result, not a failed call. `context.signal` aborts on Stop, on settle, or after 150 s.
- **Wire:** `start` / `poll` / `toolResult` / `cancel` over the one channel (the answer streams, so the page gets a
  run it polls through the chrome, not one long request). Run state is **in this process**: a run cannot survive a
  restart or move between instances, and the poll hold needs a host that can keep a request open (Node, a container, a
  Durable Object), not a request-per-isolate worker.
- Not modelled: the viewer's own usage limit and plan-based tier substitution (the tier that answers is the tier
  asked for), downsizing images to 1.2 MP (pass `prepareImage` for a canvas resize; the default validates type and
  size and sends the bytes), `modelTierApplied` for a named model (it is the tier asked for).

### `mcp`

`callTool`, `watchTool`, `invalidate`, `listTools`, `server(name)`, `describeTool`, with the contract's error codes
and `retryable` / `retryAfterMs` hints. Declared as
`mcp: { servers: [{ server: "Calendar", tools: ["list_events"], level: "admin" }] }`.

- **The manifest is an allowlist**, read from the artifact's *stored* declaration (a page cannot widen it by sending
  one), checked on every `callTool`, on `describeTool` and on `listTools` (which shows only allowed tools of servers
  the host registered and the viewer may use). Outside it is `not_in_manifest`; a viewer below the server's level is
  `blocked_by_policy`; an unregistered server is `server_not_connected`; a tool that ran and reported failure
  **rejects** `tool_error` with the whole envelope on `result`.
- **Credentials, the stated difference from Claude:** Claude calls connectors with the **viewer's** credentials. Here
  v1 uses the **host's** credentials for servers the owner declared (`createHttpToolGateway({ servers: { Calendar:
  { url, headers } } })`, `@artifactkitdev/core/adapters/mcp`, wired as `caps.tools`), so the capability is
  **owner-scoped**: a viewer can reach what the owner's credential can, within the allowlist. That is why each server
  has a `level` (default `admin`, openable to `interact`, never below), why a viewer gets `null`, and why **a page that
  declares `mcp` can never be public** (refused at share and at publish, in either order). Tokens are in the gateway's
  closure only; nothing it returns carries one, and error messages are written not to. Per-viewer OAuth is a later
  slice.
- **Cache and `watchTool`** live in the chrome provider with the contract's policy: a tool with `readOnlyHint: true`
  is stored by default (`staleTime` 0, `gcTime` 5 min), an unannotated tool only when asked, a declared write never
  (an explicit `cache` is ignored on one). `callTool` serves an entry only while younger than `staleTime` and never
  revalidates behind the page's back; `watchTool` replays a cached entry marked `revalidating`, polls on
  `refetchInterval` (floor 30 s, paused while hidden with a catch-up), coalesces watchers of one identity, and refuses
  writes (`bad_request`). 64 watches per view. Input identity is order-insensitive; `invalidate` narrows by server,
  tool or exact input and re-runs watched identities.
- **Client:** no MCP SDK is a dependency of this repo, so the gateway is a small streamable-HTTP client
  (`initialize`, `tools/list` with pagination, `tools/call`, JSON or SSE replies, session id, one transparent re-init
  if the session is forgotten). 401/403 is `needs_reauth`; network, timeout, 429 and 5xx are `server_unavailable`
  (retryable); JSON-RPC invalid params is `bad_request`. Inject `fetch` for tests; the port is `ToolGateway`.
- Not served: `host:` servers (no bridge to a viewer's device; refused at publish), per-viewer connector selection
  (`selection_required`), file arguments (`fileArgs` is absent), Claude's own artifact servers (`kind: "artifact"`;
  use `db`), `approval_required`. Optional `createMcpProvider(inner, { consent })` asks the viewer per server before the
  first call (`not_in_manifest` on a no).

### `dictation`

`start({language})`, `stop()`, `active()`, `onPartial`, `onFinal`, `onState`. Chrome only: the chrome holds the
microphone and the recognizer and gives the page text, never sound. Declared as `dictation: {}`.

- **Resolves `null`** where the chrome has no recognizer (`createDictationProvider({ recognizer })` answers
  `available` false), for guests and anonymous visitors (members only, enforced in the registry), and when undeclared.
- **Recognizer is injected.** `webSpeechRecognizer()` wraps the Web Speech API where it exists (Chromium) and is
  `null` elsewhere. Be clear about it: Chromium's Web Speech sends audio to the browser vendor's speech service, not to
  this host or to Anthropic; a host with its own speech service passes its own `Recognizer`.
- The first `start()` asks the viewer (`consent` returning `true`, `false` or `'dismissed'`); a yes or no stands for
  the view, a dismissal is asked again. The chrome shows its own Listening control through `onListening(active,
  stop)`; `viewerStop()` is its Stop. Reasons follow the contract (`stopped`, `viewer_stopped`, `hidden`,
  `time_limit` at 60 min, `not_granted`, `dismissed`, `unavailable`, `rate_limited`, `upstream_error`).
- `start` and `stop` are acknowledged at once and their outcome rides the event stream (a consent dialog can outlast
  the channel's 10 s reply budget). `no_gesture` is checked from `navigator.userActivation` where the browser exposes
  it; the chrome cannot prove a gesture that happened inside the frame, so the consent dialog is the real gate. The
  iframe also needs the browser's microphone permission policy, which is the embedding app's to grant.

### `storage` (built in)

`window.storage` and `artifactkit.storage` are an alias over the same channel (`cap: 'storage'`); the host also
still answers the original `artifactkit.storage` messages.

The level rule is enforced in the server-side module, so the chrome, the legacy channel and a direct `POST /cap/storage` all
hit the same check: personal state is open to any signed-in principal who can reach the artifact; `set` and `delete` on
`shared` state need `admin` (the editor role) or above, judged after `as_level` narrowing. A contributor (`interact`) writes
where a page's `db` rules allow, not shared storage. Reads and lists of shared state stay open to every level.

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
Tier 3 ports are optional the same way; a capability whose port is absent is not served and resolves `null`:

```ts
caps: {
  …,
  rooms: createInProcessRoomHub(),                                                   // room
  sampler: createAnthropicSampler({ apiKey: () => process.env.LLM_KEY!, models }),   // sample (host key)
  tools: createHttpToolGateway({ servers: { Calendar: { url, headers } } }),         // mcp (host credentials)
}
```

`caps` is optional piece by piece: no `docs` means `db` is not served; no `directory` means the deployment's
`AuthPolicy` identifies callers (owner, or whoever the grants name); no `grants` means owner only. The application
layer never constructs adapters.

### Serving: the shim is injected for you

The serving handler (`createArtifactHandler`, and so `createApp`) installs `claude.use` into any page that
declares `capabilities`; a page that declares none is served byte for byte as stored. The script is a constant
built at build time from `src/browser/compat-entry.ts` (`npm run build:shim`, committed as
`src/browser/compat-shim.generated.ts`, and a test fails if it is stale): no network, no external `src`,
versioned with the contract pin (`COMPAT_SHIM_VERSION`, e.g. `claude-0.2.75+<hash>`).

- It goes in as the first thing in `<head>`; with no head, right after `<html>`; with no `<html>`, right after the
  doctype (never before it: that would put the page in quirks mode). A scanner that skips comments, scripts,
  textareas and quoted attributes finds the spot, so a `<head>` inside a string does not fool it.
- Idempotent: a real `<script data-artifactkit-shim>` already in the page is left alone, and the script itself
  refuses to install twice.
- **CSP is unchanged**, built from the same `Limits` as the validator. The contract's `script-src` already carries
  `'unsafe-inline'`, and adding a nonce or hash there would make browsers ignore it, breaking the author's own
  inline scripts. A custom policy that lacks `'unsafe-inline'` gets the shim's `sha256` added (`allowShimInCsp`).
- Unframed (a raw share link, no chrome to answer) `claude.use()` resolves `null` at once rather than after the
  10 s bridge timeout.
- Opt out with `createArtifactHandler({ injectShim: false })` if you bundle `./browser/compat` yourself.

### Chrome side: `mountCapabilities`

A host's viewer page mounts the broker in a few lines:

```ts
import { mountCapabilities } from '@artifactkitdev/core/browser/mount';

const chrome = await mountCapabilities({
  frame: iframe,                       // the <iframe> showing /v/{id}?t=… (anything with .contentWindow)
  artifactId,
  loadedVersion: version,              // makes artifact.publish a compare-and-set and reloads on newer
  onNewVersion: () => iframe.contentWindow?.location.reload(),
  headers: () => ({ authorization: `Bearer ${token}` }),   // or { 'x-artifactkit-share': shareToken }
  // providers: { downloads: createDownloadsProvider({ … }) },   // chrome-only capabilities need your UI
});
// when the frame goes away:
chrome.dispose();
```

It fetches the manifest (what *this* viewer may run), builds one provider per entry (`db` wrapped so snapshots
refresh from the activity cursor, polled every 2 s by default from `GET …/cap/events`, which is authenticated like
every other `/cap` call, so a directory or share-link viewer is not refused by the API's own policy; `assets`
wrapped so bytes become base64; `mcp` and `room` wrapped for their caches and streams; `files` without `download`,
which the chrome must supply), and routes the frame's
`artifactkit.cap` messages through `createCapabilityHost`, which accepts a message only from that frame. Chrome-only
capabilities (`downloads`, the `comments` composer, the `permissions` panel) need UI the helper does not own; pass
them as `providers` and they win over the HTTP ones. A capability that exists only in the chrome (`downloads`,
`dictation`), or spends on the viewer's behalf (`sample`, whose consent comes from a supplied `permissions` provider),
is advertised only when a provider for it was supplied, so `claude.use` returns `null` rather than a namespace whose
calls fail. The poll shows a viewer only `artifact.published`, `artifact.updated` and `artifact.data.changed` for
paths they may read, without actor ids. A refused or failed poll is reported through `onActivityError` (once per
failing streak, `auth: true` for 401/403) and `chrome.activity.state()`, never silently treated as "no news".

The artifact page is untrusted and can post any `artifactkit.cap` message, not only the ones its namespaces send, so
the host (not the providers behind it) decides what is reachable. A request is dispatched only when the capability is
in the manifest this viewer was given (a supplied provider for a name the server left out is not registered, and the
host refuses it anyway), the operation is one the page's namespace defines for that capability (`PAGE_OPS` in
`src/browser/page-ops.ts`; pass `ops` to `createCapabilityHost` to add a custom capability's), and the arguments are
a bounded tree of plain data (depth 32, 250,000 values, 64 MiB). `permissions.record` is not a page operation: the
consent write is made by the chrome's own dialog flow, so a page cannot fabricate a consent. A refused request gets a
typed error and reaches no provider and no server.
`scripts/demo-chrome.ts` is the same thing written out by hand.

## Publishing

### Fragments

Claude pages are usually HTML fragments (a `<title>`, `<style>`, markup, `<script>`, no doctype). The page contract
still requires one complete document and `validatePage` stays strict. Wrapping is a separate, explicit step:

```ts
import { normalizeFragment } from '@artifactkitdev/core';
normalizeFragment('<title>Queue</title><style>…</style><h1>Hi</h1>');
// <!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
// <title>Queue</title><style>*,*::before,*::after{box-sizing:border-box}html,body{margin:0}</style></head><body>…</body></html>
```

The first top-level `<title>` is lifted into `<head>` (one inside a script string or comment is not a title). Anything
`validatePage` would already accept as a complete document is returned byte for byte, so it is idempotent; empty input
is returned unchanged for the validator to reject. Opt in per call: `normalize: true` on `artifact_publish`,
`artifact_update`, `POST /api/artifacts`, `PATCH /api/artifacts/{id}` and upload tickets, or `--normalize` on the CLI.
Edits (`edits` / `--replace`) apply to the stored page and are never normalized.

### Page policy: a host's own validator, default wrapping, and notes

A host can tell the kit how to treat a page without wrapping the tools. `Deps.pages` takes three optional hooks
(ADR 0011); leave it out and nothing changes:

```ts
const deps = {
  // …
  pages: {
    // Prepare the html before it is validated. `requested` is the caller's own `normalize` flag; ignore it to always wrap.
    normalize: ({ html, title, requested }) => ({ html: wrapIfNeeded(html), notes: [{ code: 'wrapped_fragment', message: 'Wrapped in a document.' }] }),
    // Replaces the kit's validator. Throw `invalid(...)` to refuse, or return `{ bytes, warnings }`.
    validate: (html, limits) => myParserBasedCheck(html, limits),
  },
};
```

- **`validate`** receives the final page (after normalization, and for `edits` after they are applied to the stored page)
  and the policy `limits`. A `DomainError` it throws reaches the caller with its own message and `detail`. Any other
  error it throws, or a report that is not `{ bytes, warnings }`, refuses the page with a generic `invalid` answer
  that does not repeat what the host's code threw: a validator that fails never lets a page in. The kit still records the
  size itself and still refuses a page over `limits.maxBytes`. The serving CSP is unaffected.
- **`normalize`** returns the html to validate and a list of notes. A hook that throws or returns a malformed result
  refuses the page the same way. The default, with no hook, wraps a fragment only when the caller asked for it.
- **Notes** are messages the tool returns to the agent. `artifact_publish`, `artifact_update`, `POST /api/artifacts`,
  `PATCH /api/artifacts/{id}` and a redeemed upload ticket add `notes: [{ code, message }]` to the artifact they
  already return, and `note: "<message>"` when there is exactly one. Both are absent when nothing was said, so an
  answer without notes is unchanged. The built-in normalizer emits `wrapped_fragment` when it wraps.
- **`updateArtifactDetailed(deps, input)`** returns `{ meta, notes? }`. `updateArtifact` is unchanged and still returns
  the bare metadata.

### Upload tickets: a page without passing it through an agent's context

`artifact_upload_url` (MCP) or `POST /api/uploads` mints a short-lived, single-use URL. The agent runs one `curl`;
the HTML never enters its context:

```bash
curl -sS -X PUT -H 'content-type: text/html' --data-binary @page.html "<url from artifact_upload_url>"
```

| property | how |
|---|---|
| credential | the ticket in the URL; the PUT needs no `Authorization` |
| scope | one artifact id (or `new` for a publish) and one operation; a ticket for A on B's URL is refused and **not** burned |
| what it may do | fixed at mint by the authenticated caller (title, version guard, capabilities, contract, normalize); the uploader cannot widen it |
| lifetime | 5 minutes by default, 15 at most |
| single use | `UploadTicketLedger.take` removes the record atomically; a replay, or the loser of a race, is `403` |
| size | the page limit; a declared `Content-Length` over it is `413` and keeps the ticket, an undeclared body is cut off at the cap and spends it; counted in bytes |
| checks | the same version guard as `PATCH` and the owner-or-admin rule. The version is checked **at mint** (a stale `expectedVersion` is refused then, `409`, with the update's own error, and no ticket is minted) and again at redeem (a write may land in between: `409`, ticket spent). The owner-or-admin rule is also re-checked at redeem, in case a grant was withdrawn |
| signing | the deployment's `TokenSigner` (`ut1.<id>.<scope>.<exp>.<sig>`), so a forged or altered ticket never reaches the ledger |
| id and domain | the ticket id is `runtime.ids.ticketId()` when the host supplies one (1 to 128 letters, digits, `_` or `-`, so it is safe in the URL path), else `shareToken()`. The leading `ut1` is `deps.ticketDomain` (1 to 32 letters, digits, `_`, `-`); a host with its own ticket format sets both, so a ticket the kit mints verifies in the host's route and the reverse (ADR 0012). Defaults leave every existing ticket valid |

It needs `deps.caps.tickets` (an `UploadTicketLedger`); without one the mint answers `501 unsupported`. The memory
adapter has one (`adapter.tickets`, or `createMemoryTicketLedger()` for another store), which is atomic **within one
process**: a multi-instance or serverless deployment needs a shared ledger. The Postgres and Supabase adapters ship
one (`adapter.tickets`): `take` is a single `DELETE ... RETURNING`, so a racing second redemption finds nothing, and
`put` admits one mint at a time (advisory lock) and sweeps a bounded batch of expired rows, so there is no cron to run.
Its table comes from the additive migration `UPLOAD_TICKET_SCHEMA_SQL` (Postgres, also part of `adapter.schema`) or
`SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL` (Supabase), see [native-stores](native-stores.md#the-upload-ticket-ledger).
Wire it with `caps: { tickets: adapter.tickets }`.
The ticket is in the URL, so keep it out of logs you share; it is spent after one use either way.

### CLI

```bash
artifactkit publish ./queue.html --title "Queue" --normalize --capabilities '{"db":{}}' [--contract claude-0.2.75] [--upload]
artifactkit publish ./queue.html --id art_… [--normalize]
artifactkit update art_… ./queue.html --expected-version 3 [--capabilities '{}'] [--normalize] [--upload]
artifactkit get art_… [--version n] [--out file]
artifactkit list [--limit n]
```

`--capabilities-file f` reads the declaration from a file. On `update`, omitting `--capabilities` keeps the stored set,
`'{}'` clears it, anything else is the full new set. The same carry-forward behavior applies to `publish --id`.
The CLI reads authenticated `GET /api/contract` for `limits.maxBytes` and `uploadTickets`. It uses raw upload tickets
when offered and checks the normalized UTF-8 page size before minting/uploading. Older hosts without the discovery
route retain inline JSON transport. `--upload` requires the ticket flow; `--inline` forces JSON.
`publish --id` reads the current version once and still sends a compare-and-set: a concurrent update is refused,
never retried automatically. The CLI is `runCli(argv, io)` in `src/cli/run.ts`, so it is tested against the in-process handler.
Chrome side (a page-embedding app), roughly forty lines: `fetchManifest`, `createHttpProvider(name, …)`,
`createDbProvider(inner, createActivityWatcher(…))`, `createCapabilityHost({ frame, providers, manifest })` (the manifest is also what it enforces), then
`window.addEventListener('message', host.onMessage)`. `scripts/demo-chrome.ts` is a working example. The Tier 3
providers wrap the HTTP provider the same way: `createRoomProvider(http('room'))`,
`createSampleProvider(http('sample'), { consent })`, `createMcpProvider(http('mcp'))`, and for `dictation` (no server
call) `createDictationProvider({ recognizer: webSpeechRecognizer(), consent })`.
Page side: bundle `@artifactkitdev/core/browser/compat` and call `installClaudeCompat()` before the page's script.

## Adding a capability

One module per capability so work merges cleanly: (1) set `status: 'served'` and its `validate` in
`src/domain/capability/registry.ts`; (2) write `src/application/capabilities/<name>.ts` and register it through
`createCapabilityService(deps, { modules })`; (3) if it streams or is chrome-only, a provider in
`src/browser/providers/<name>.ts`; (4) a factory in `src/browser/compat.ts` (`FACTORIES`); (5) a line in
`scripts/contract-fixture.ts`; (6) a port under `src/ports/<name>.ts` re-exported from `src/ports/index.ts`, with a
conformance entry for every adapter; (7) run `npm run build:shim`, because the served shim is a build of `compat.ts` and
`tests/shim.test.ts` fails while the committed bundle is stale.

## Stores

| port | memory | fs | KV | postgres / supabase |
|---|---|---|---|---|
| `ArtifactStore` keeps `capabilities`/`contract` | yes | yes | yes | yes (columns on the artifact row; run the migration first, see [native-stores](native-stores.md)) |
| `GrantStore` | yes | yes | not yet | yes (`artifact_grant`) |
| `DocStore` | state-backed | state-backed | state-backed (no conditional put) | native (`artifact_document`): SQL where/order/limit/cursor, atomic batch, atomic conditional write |
| `PrincipalDirectory` | reference (tokens in config) | same | same | yours (for example a Supabase-backed one) |
| `AssetStore` | yes (`adapter.assets`) | yes (`<root>/assets/<artifact>/<id>`) | not yet | not yet |
| `FileSource` | memory, local directory, git (`artifactkit/adapters/files`) | same | same | same (a source is not a store) |
| `RoomHub` | in-process (`adapters/room`) | same (in memory, one process) | same | same; a shared hub (Durable Object, Redis) is the cross-instance answer |
| `Sampler` | Anthropic Messages API (`adapters/anthropic`), host key | same | same | same |
| `ToolGateway` | streamable-HTTP MCP client (`adapters/mcp`), host credentials | same | same | same |

`RoomHub`, `Sampler` and `ToolGateway` hold no artifact data, so there is nothing for a store to keep; they are
infrastructure ports, each with a conformance suite (`tests/room-hub.test.ts`, `tests/sampler.test.ts`,
`tests/tool-gateway.test.ts`). Declaring them works on Postgres and Supabase too: those stores keep the declaration (run the migration in
[native-stores](native-stores.md) first), and none of these ports needs a table.

What differs on the native stores (full list, SQL/evaluator agreement and upgrade notes in
[native-stores](native-stores.md)): object key order is not preserved, U+0000 and unpaired surrogates in a document
are refused, and a few query shapes (object-valued comparisons, ordering by arrays/objects) are finished by the
application's evaluator instead of SQL.

## Known gaps

- **Fragment pages** are wrapped only when the publisher opts in (`normalize`); the validator itself is unchanged,
  so a fragment sent without it is still refused with a message that names the flag. The reset CSS in the skeleton
  is ours (Claude's published typings do not spell out its exact text), so a page relying on a particular reset
  should say so in its own `<style>`.
- The upload ledger is memory-only here; a shared one is the deployment's.
- The shim is built with esbuild (a transitive dev dependency through wrangler, not declared directly); the
  generated file is committed, so consumers never need it. `compat.ts` now carries all thirteen namespaces, including
  room, sample, mcp and dictation.
- Nothing in Claude's capability list is unserved. What remains is about adapters: `room` and `sample` state is per
  process (a shared hub or run store is an adapter nobody has written), and Postgres/Supabase `AssetStore` does not exist.
- **Assets over a size-limited body.** A full 20 MiB upload is one ~27 MiB JSON request; there is no chunked protocol yet.
- **Bare `/_blob/<id>`.** Claude resolves it from every page; here it needs a token (see `assets`).

### File limits and agent harnesses

`deps.limits.maxBytes` sets the final HTML page cap (default 512 KiB). Both the authenticated publishing
contract and minted ticket's `maxBytes` report this effective cap. The asset-store byte/file limits are
separate. A serverless deployment can impose a smaller HTTP request-body ceiling; set the page cap
accordingly, including normalization and any host-injected content. Raw uploads avoid JSON escaping overhead.

Use the CLI when the file is on the agent's machine: it reads locally, checks the limit, mints a ticket
and uploads in one invocation without placing the file in model context. Hosted MCP servers cannot read
the agent's disk. When only connector tools are available, mint `artifact_upload_url`, then PUT the file
to that exact returned destination. Permit that upload path on your chosen host in the agent harness,
keep bearer tokens in environment variables, and treat the returned ticket URL as a short-lived credential.
Never broadly allow arbitrary destinations or write ticket URLs to shared logs. New MCP tools may require
a refreshed connection or new agent session before the harness exposes them. A local-stdio `file_path`
extension would need a filesystem allowlist and is not enabled by this remote workflow.
