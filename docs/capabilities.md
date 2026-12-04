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
mean `db`?"), a capability that is part of Claude's contract but not served here yet (`assets`, `files`, `room`,
`sample`, `mcp`, `dictation`: refused rather than silently resolving to `null`), a bad option, a malformed rule.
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

### `storage` (built in)

`window.storage` and `artifactkit.storage` are an alias over the same channel (`cap: 'storage'`); the host also
still answers the original `artifactkit.storage` messages.

## Wiring a deployment

```ts
const adapter = createMemoryAdapter();            // or createFsAdapter(root)
const deps: Deps = { …, caps: { grants: adapter.grants, docs: adapter.docs, directory } };
const api = createApiHandler({ deps, auth, capabilities: { consentRequired: [] } });
```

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
| `ArtifactStore` keeps `capabilities`/`contract` | yes | yes | yes | yes (columns on the artifact row; run the migration first, see [native-stores](native-stores.md)) |
| `GrantStore` | yes | yes | not yet | yes (`artifact_grant`) |
| `DocStore` | state-backed | state-backed | state-backed (no conditional put) | native (`artifact_document`): SQL where/order/limit/cursor, atomic batch, atomic conditional write |
| `AssetStore` | not yet | not yet | not yet | not yet (TODO when its port lands) |
| `PrincipalDirectory` | reference (tokens in config) | same | same | yours (seanspeaks.me supplies a Supabase-backed one) |

What differs on the native stores (full list, SQL/evaluator agreement and upgrade notes in
[native-stores](native-stores.md)): object key order is not preserved, U+0000 and unpaired surrogates in a document
are refused, and a few query shapes (object-valued comparisons, ordering by arrays/objects) are finished by the
application's evaluator instead of SQL.

## Known gaps

- **Fragment pages.** Claude publishes HTML fragments and wraps them. artifactkit's page contract is one complete
  document, so a fragment (like the Application Queue) must be wrapped by the publisher or ingest step. Not done
  here: the contract is not loosened.
- **Shim injection.** The served page needs the compat bundle before its own script. The package exports the source
  (`./browser/compat`); a literal that the serving handler injects (as it does for the comment picker) is a follow-up.
- Not served: `assets`, `files`, `room`, `sample`, `mcp`, `dictation`.
