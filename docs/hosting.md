# Hosting, domains, and the MCP surface

Three moving parts: where the pages are served, what the domains point at, and how agents reach the
tools. None of them is in the core — that is why they are configuration here and not code.

## 1. Serving (pick one)

### Cloudflare Workers + KV — the reference deployment

`wrangler.jsonc` deploys `examples/worker.ts`. It is the same fetch handler the Node demo runs; only
`BodyStore`/`ArtifactStore` (KV) and `TokenSigner` (WebCrypto) differ.

```bash
npm i -D wrangler
npx wrangler kv namespace create ARTIFACTS      # copy the id into wrangler.jsonc
npx wrangler secret put VIEW_SECRET             # ≥16 characters; rotating it invalidates view links only
npx wrangler deploy
npx wrangler deploy -c wrangler.redirect.jsonc  # the .io → .dev redirect
```

What you get: `/v/<id>?t=<token>` for staff views, `/s/<token>` for public links, `/health` for a
probe. Staff-view tokens are minted by your MCP server (or any caller holding `VIEW_SECRET`), which
is what keeps the worker stateless.

Local check, no account needed: `printf 'VIEW_SECRET=local-dev-secret-0123456789\n' > .dev.vars` then
`npx wrangler dev --local` — `/health` answers, a KV-backed `/v/<id>?t=` serves 200 with the policy
header, a missing token is 403, an unknown share link is 404. That is the exact configuration this
repo was verified with; `.dev.vars` is gitignored.

**KV capabilities, stated plainly:** no compare-and-set, listings propagate for up to a minute, and
bodies/metadata are separate writes. That means "last writer wins" between *instances*. For one writer
— a personal server, a team behind one MCP — it is correct in practice. For concurrent agents, run the
Postgres adapter. Do not run KV and pretend it is Postgres.

### Docker / any Node host

```bash
npm ci && npm run build
VIEW_SECRET=$(openssl rand -hex 32) npm run demo   # or mount examples/memory-server.ts behind your proxy
```

With the filesystem adapter, pin **one instance** and put a volume on the data directory: the fs
adapter also lacks compare-and-set, and two replicas over one volume is two writers.

## 2. Domains

| Domain | Points at | Record |
|---|---|---|
| `artifactkit.dev` | the serving worker | Workers custom domain (Cloudflare manages the record) |
| `artifactkit.io` | the redirect worker | Workers custom domain, or an A/AAAA-free `_redirect` rule |

Both zones must live in the same Cloudflare account as the workers. If `.io` stays outside Cloudflare,
a plain 301 at that registrar does the same job; the redirect worker is only there so the mapping is
versioned with the code.

`artifactkit.dev` is canonical: links, npm README, docs. `.io` is insurance for people who type it.

## 3. The MCP surface

`src/mcp/tools.ts` exposes tools over the same use cases the HTTP adapter uses. The publishing workflow uses:

`artifact_publish` · `artifact_update` · `artifact_get` · `artifact_list` · `artifact_share` ·
`artifact_unshare` · `artifact_delete`

It is framework-free: `createArtifactTools(deps, options)` returns specs plus a `call()`. Mount it on
the official SDK, or — the case this was built for — roll it into an MCP server you already run:

```ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerArtifactTools } from '@artifactkitdev/core/mcp';
import { delegatedAuth } from '@artifactkitdev/core/mcp';

const server = new McpServer({ name: 'my-mcp-server', version: '1.0.0' });

registerArtifactTools(server, deps, {
  auth: delegatedAuth(),
  baseUrl: 'https://artifactkit.dev',
  // your server already authenticated; hand it the principal it resolved
  principalFrom: (extra) => ({ principal: { id: extra?.session?.user?.id ?? 'anonymous' } }),
});
```

`McpServer.registerTool()` wants a Zod schema or raw shape, not JSON Schema. With it, pass a
`schemaAdapter` (Zod 4: `(s) => z.fromJSONSchema(s).shape`); `only: [...]` mounts a subset of the tools.

`registerArtifactTools` uses `registerTool()` when the SDK has it and falls back to `tool()`, so it
mounts on either generation. The host server pins its own SDK version.

### Artifact review

Use `artifact_list` to pick an owned artifact. `artifact_review` returns the selected version and, in
an MCP Apps client, opens a private static preview with comments and a reply form. In any client,
`artifact_comments` lists threads and the version each quote came from, and `artifact_comment_reply`
posts with the signed-in identity. Agents can follow the [review skill](../assets/skills/artifactkit-review/SKILL.md).
With the opt-in `agentComments: true` they can also start a thread on a block, resolve one, and declare which agent
spoke; see [Agent-authored comments](comments.md#agent-authored-comments).

For an MCP Apps host using the SDK above, register the resource and pass `reviewApp: true` to the tool
adapter. For custom tool registries, forward both tool registration and tool result `_meta`.

```ts
import {
  ARTIFACT_REVIEW_URI,
  ARTIFACT_REVIEW_MIME_TYPE,
  artifactReviewResource,
} from '@artifactkitdev/core/mcp';

server.registerResource('artifactkit-review', ARTIFACT_REVIEW_URI,
  { mimeType: ARTIFACT_REVIEW_MIME_TYPE }, artifactReviewResource);
```

Mount the review, comments, and reply tools together for the full panel. Restrict the tools to the
same artifact read and comment write scopes you use elsewhere. Snapshots up to 256 KiB go to the
view in tool result metadata and use an isolated HTML frame. The preview supports inline styling
and embedded raster images. Use the regular artifact view for interactive pages or larger documents.

When the host supplies an event log, `artifact_events` polls changes to one owned artifact. Use the
returned `cursor` as the next `after`. `hasMore` means the page was full, so the next page may be
empty. This works across stateless requests without an open stream.

For local validation, run an MCP Apps-capable client or MCPJam Inspector against your own development
server using a test artifact. Call `artifact_review`, confirm that the selected version opens, and
post a test reply from the review panel.

### Auth is a policy, default off

| Mode | Use when | Owner identity |
|---|---|---|
| `anonymous` (default) | laptop, VPN, single-user box | one configured owner name |
| `bearer` | shared server, agents with tokens | token → owner map, constant-time compare |
| `delegated` | mounted inside a server that already authenticates | the host's principal, passed in |
| `oidc` | people sign in with Google Workspace, Entra, Okta, Auth0, Keycloak | a verified claim (`sub` by default) |

```bash
ARTIFACTKIT_AUTH=bearer ARTIFACTKIT_TOKENS="tok_a=alice,tok_b=priya"
```

`oidc` verifies the bearer token locally against the provider's JWKS: issuer, audience, signature,
expiry (with a configurable skew), and an optional email-domain allowlist that reads both `email`
and Google's `hd` claim. Key rotation costs one refetch, not a restart, and the key set is cached for
five minutes by default. It never runs a redirect flow — whatever mints the token keeps that job —
so the same adapter serves every provider at once.

```bash
ARTIFACTKIT_AUTH=oidc \
ARTIFACTKIT_OIDC_ISSUER=https://accounts.google.com \
ARTIFACTKIT_OIDC_AUDIENCE=$OIDC_CLIENT_ID \
ARTIFACTKIT_OIDC_JWKS=https://www.googleapis.com/oauth2/v3/certs \
ARTIFACTKIT_OIDC_DOMAINS=yourcompany.com,partner.example
```

Configure it in code with `oidcAuth({ issuer, audience, jwks, allowedDomains })` when you want
`ownerClaim: 'email'`, a wider algorithm list or a cached key set you fetch yourself. A token with
an unverified email (`email_verified: false`) cannot pass a domain check: that claim is one its
holder wrote, not one the provider checked.

Ownership is always the authenticated principal — never an argument the model supplies. `artifact_list`
returns only that owner's artifacts, `artifact_get` refuses someone else's, and update/share/delete go
through the aggregate's owner check.

Not built yet, on purpose: an MCP OAuth server (the redirect and consent flow). If the host already
speaks OAuth, use `delegated`; if your users have tokens from an identity provider, use `oidc`.
Running a second login flow inside a self-hosted tool is the wrong default.

## 4. Operational notes

- **Rotating `VIEW_SECRET`** invalidates every outstanding staff view link (they live minutes) and
  nothing else: share links use random tokens in the store, not signatures.
- **Share-link revocation** is immediate in the store, but the worker sends `private, max-age=60`, so a
  reader's browser may show a cached copy for up to a minute.
- **KV eventual listing** means a freshly published artifact can take up to a minute to appear in
  `artifact_list`. `artifact_get` by id is immediate.
- **Backups**: the store is the source of truth. For KV, `wrangler kv key list` → export; for fs, copy
  the data directory; for Postgres, `pg_dump`.
- **Postgres next to your own tables**: pass `{ schema: 'artifactkit' }` to `createPostgresAdapter` so every table and
  function lives in a schema of its own and cannot collide with a table that already has the same name. Behind a
  transaction-mode pooler run the migration over a direct connection; the adapter itself needs no session state
  (`docs/native-stores.md`, "Running next to tables you already have").

### Deleting an artifact

`deleteArtifact` (also `DELETE /api/artifacts/:id` and `artifact_delete`) removes the metadata first, then
sweeps everything that belongs to the artifact so nothing is left behind:

1. artifact state (before the metadata: if it fails, the artifact is still there and the whole delete can be
   retried);
2. the metadata and the share link;
3. bodies, then each port's optional `removeArtifact(artifactId)`: `comments`, `access`, `requests`, `codes`,
   `invites`, `leads`, `analytics`, `embedGrants`, `caps.grants`, `caps.docs`, `caps.assets`. A port without the
   method is skipped; one you do not wire is not touched;
4. every `ArtifactRemovalHook` in `deps.removalHooks`, in order. This is how a host sweeps data the kit cannot
   see: its own tables, a search index, a CDN. A hook is `{ name, removeArtifact(id) }` and must be idempotent.

Steps 3 and 4 are best-effort and independent: a sweep that throws never brings the artifact back and never stops
the sweeps after it. The result is `{ bodiesDeleted }`, plus `partial: [{ sweep, message }]` (also in the HTTP
and MCP responses) when something failed. To finish the job, call `purgeArtifactRemnants(deps, { id })` once the
cause is fixed. It runs every sweep again, refuses an artifact that still exists, and is safe to repeat. It is a
host-side function on purpose: with the metadata gone there is no owner left to authorise it.

| | memory | filesystem | Cloudflare KV | Postgres | Supabase |
|---|---|---|---|---|---|
| comment threads | sweep | sweep | sweep | `store.remove` + sweep | `artifactkit_remove` |
| state, all scopes | sweep | sweep | sweep | sweep | sweep |
| access settings, leads, views | sweep | leads | n/a | n/a | foreign-key cascade |
| invites and their views | sweep | n/a | n/a | sweep | n/a |
| bodies that are not versions | stored, swept | stored, swept | stored, swept | `artifact_blob`, swept | refused (`unsupported`) |

Bodies are keyed `<artifactId>/<version>`; a host may also store `<artifactId>/<name>` (a proposal, a draft).
Postgres persists those in `artifact_blob` (created by `adapter.schema`; a host that owns its tables adds that
one table, or its writes fail with the "schema is out of date" error rather than losing data). Supabase stores
version bodies only and now throws `unsupported` for any other key, where it used to buffer it in memory and drop it.
The upload-ticket ledger is not swept: tickets expire on their own and one for a deleted artifact redeems to
`not_found`.

### Erasing one person

Deleting an artifact removes everything about one page. A "delete my data" request is the other way round: one
address, across every artifact. That is `erasePerson(deps, { email })`, exported beside `purgeArtifactRemnants`.
It is host-side only, with no HTTP, MCP or CLI route: **check that the request really comes from that person before
you call it**.

```ts
const result = await erasePerson(deps, { email });
// { removed: { access: 1, leads: 2, crm: 1 }, skipped: [], retained: [{ store: 'comments', reason: '…' }, …] }
```

The address is trimmed and lower-cased, and an invalid one is refused before anything is touched. Stored addresses
match in any case but only exactly: erasing `a@example.com` leaves `aa@example.com` alone. No artifact is deleted
and no owner changes.

Read the whole result before you answer the person:

- `removed`: rows removed per store and hook. A second run returns zeros.
- `partial: [{ sweep, message }]`: sweeps that failed. The others still ran. Fix the cause and run it again.
- `skipped`: stores you wired that hold addresses but have no `removePerson`, such as your own adapter.
  **Nothing was erased from them.**
- `retained`: data this function never touches, listed below. It is never empty.

The kit calls the optional `removePerson(email)` on `access` (the person's named grants; other settings stay, and
the settings `rev` moves so a save based on an older read is refused), `caps.grants` (`email` grants), `codes`,
`requests`, `invites` (with the views attributed to them) and `leads`. For data it cannot see, register
`deps.personRemovalHooks`: `{ name, removePerson(email) }`, idempotent, returning a count or nothing. That is where
a CRM, your mail provider, an analytics profile keyed by address (the email gate sends the address as the
`distinct_id` of `artifact.lead.captured`) and your own tables belong.

| | memory | filesystem | Cloudflare KV | Postgres | Supabase |
|---|---|---|---|---|---|
| access settings grants | yes | no store | no store | no store | yes |
| `email` capability grants | yes | yes | no store | yes | yes |
| verification codes | yes | no store | no store | no store | no store |
| access requests | yes | no store | no store | no store | no store |
| invites and their views | yes | no store | no store | yes | no store |
| email gate leads | yes | yes | no store | no store | yes |

"No store" means that adapter ships none. If you wire your own or another adapter's, it needs `removePerson` or it
shows up in `skipped`. Postgres and Supabase need the current schema (`adapter.schema`, idempotent); against an
older one the access, grant or lead sweep lands in `partial`.

**Not erased, in any adapter.** The kit has no safe way to decide whether these name a person, so it does not guess:

- **Comments.** The text, `authorName`, `authorId` and the free text in `origin` are all kept. Under the built-in
  HTTP and capability routes both author fields are your principal id, so if your ids are addresses, the address is
  there. Search and edit comments in your own store if the request covers them.
- **Principal ids.** Artifact owners and version authors, `principal` grants, state scopes, documents, uploaded
  files, and the actor on activity records and webhook deliveries. Opaque ids are not addresses; ids that are
  addresses stay.
- **Content.** Page bodies, state values, documents and files can contain anything.
- **Analytics.** A viewer key is a keyed digest of a random browser cookie. It cannot be matched to an address.
- **Elsewhere.** The message provider's own records, your logs and backups, and the in-memory rate limiter, which
  forgets on its own.

## 5. What each adapter gives you

| | memory | filesystem | Cloudflare KV | Postgres |
|---|---|---|---|---|
| artifacts, bodies, shares | yes | yes | yes | yes |
| artifact state | yes | yes | yes | yes |
| state compare-and-set | yes | yes (single process) | **no** — throws `unsupported` | yes |
| event log (activity cursor) | yes | yes (single process) | **no** | yes |
| webhook subscriptions | yes | — | — | yes |
| concurrent processes | no | no | yes | yes |

Two gaps are deliberate. KV cannot compare-and-set and has no monotonic sequence, so a KV-only
deployment has state but no activity cursor and no webhooks: **put the event log and subscriptions in
Postgres** (Hyperdrive on Workers, or any managed Postgres) if you want them. The filesystem adapter
is single-process for the same reason it always was, and its event cursor comes from a counter file.

Everything is a port, so the missing cells are an adapter away rather than a redesign.

### Discovering publish limits

Authenticated `GET /api/contract` reports `{ limits: { maxBytes }, uploadTickets }` from this host's
actual `deps.limits` and ticket ledger. `HEAD` checks access with an empty body. Configure the final
page cap with `deps.limits.maxBytes`; the upload ticket reports the same cap. Consider your platform's
request-body ceiling separately from artifact asset-store limits. See [file publishing](capabilities.md#file-limits-and-agent-harnesses).
