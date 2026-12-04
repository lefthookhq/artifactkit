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

It fetches the manifest (what *this* viewer may run), builds one HTTP provider per entry (wrapping `db` so
snapshots refresh from the activity cursor, polled every 2 s by default), and routes the frame's
`artifactkit.cap` messages through `createCapabilityHost`, which accepts a message only from that frame. Chrome-only
capabilities (`downloads`, the `comments` composer, the `permissions` panel) need UI the helper does not own; pass
them as `providers` and they win over the HTTP ones, and anything left unprovided reads as `null` to the page.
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
| checks | the same version guard as `PATCH` (a stale version is `409`, ticket spent) and the owner-or-admin rule, **re-checked at redeem** in case a grant was withdrawn |
| signing | the deployment's `TokenSigner` (`ut1.<id>.<scope>.<exp>.<sig>`), so a forged or altered ticket never reaches the ledger |

It needs `deps.caps.tickets` (an `UploadTicketLedger`); without one the mint answers `501 unsupported`. The memory
adapter has one (`adapter.tickets`, or `createMemoryTicketLedger()` for another store), which is atomic **within one
process**: a multi-instance deployment needs a shared ledger (a Durable Object, or a row with a conditional delete).
The ticket is in the URL, so keep it out of logs you share; it is spent after one use either way.

### CLI

```bash
artifactkit publish ./queue.html --title "Queue" --normalize --capabilities '{"db":{}}' [--contract claude-0.2.75] [--upload]
artifactkit update art_… ./queue.html --expected-version 3 [--capabilities '{}'] [--normalize] [--upload]
artifactkit get art_… [--version n] [--out file]
artifactkit list [--limit n]
```

`--capabilities-file f` reads the declaration from a file. On `update`, omitting `--capabilities` keeps the stored set,
`'{}'` clears it, anything else is the full new set. `--upload` sends the page through a ticket instead of the request
body. The CLI is `runCli(argv, io)` in `src/cli/run.ts`, so it is tested against the in-process handler.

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
| `ArtifactStore` keeps `capabilities`/`contract` | yes | yes | yes | **no**: publishing a declaration is refused as `unsupported` |
| `GrantStore` | yes | yes | not yet | not yet |
| `DocStore` | state-backed | state-backed | state-backed (no conditional put) | not yet (native `documents` table is a later slice) |
| `PrincipalDirectory` | reference (tokens in config) | same | same | yours (seanspeaks.me supplies a Supabase-backed one) |

## Known gaps

- **Fragment pages** are wrapped only when the publisher opts in (`normalize`); the validator itself is unchanged,
  so a fragment sent without it is still refused with a message that names the flag. The reset CSS in the skeleton
  is ours (Claude's published typings do not spell out its exact text), so a page relying on a particular reset
  should say so in its own `<style>`.
- The upload ledger is memory-only here; a shared one is the deployment's.
- The shim is built with esbuild (a transitive dev dependency through wrangler, not declared directly); the
  generated file is committed, so consumers never need it.
- Not served: `assets`, `files`, `room`, `sample`, `mcp`, `dictation`.
