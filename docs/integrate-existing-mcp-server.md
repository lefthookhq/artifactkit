# Integrating the kit into an existing MCP server that has its own store and auth

Short version: your server keeps its transport, its OAuth, its view tokens and its routing. What changes
is *which code answers* the artifact tools and *which store* holds the pages. artifactkit contributes the
domain, the use cases and a Postgres adapter; nothing else of it has to be used.

This guide assumes the server already publishes and serves HTML artifacts through its own code, with a
blob or key-value store, and that you want to move onto the kit's use cases without changing what agents
see.

## Decide the destination store first

Check what the server stores artifacts in today. A blob store with conditional writes (etags,
`onlyIfMatch`) can enforce the version guard, and a repository built on one is correct. It simply cannot
participate in the things the rest of the kit assumes: comment threads joined to users, row-level
security, moderation queries, and one backup story next to the application's other data. That is the
reason to move to Postgres (or a Supabase-flavoured pool). If you stay on a blob store, write a
`Storage`/`ArtifactStore` adapter that declares its [store capabilities](adr/0002-store-capabilities.md)
honestly instead.

## What changes, file by file

| In your server | Becomes |
|---|---|
| tool handlers (`artifacts/tools.ts`) | The handlers stay, but each one calls `publishArtifact`, `updateArtifact`, `getArtifact`, `listArtifacts`, `shareArtifact`, `unshareArtifact`, `deleteArtifact` from `artifactkit`. Names, schemas and descriptions unchanged, so no agent config changes. |
| repository / blob store module | Deleted. Replaced by `createPostgresAdapter(pool)` (or a Supabase-flavoured pool) sharing the application's database. |
| view and routing (`serve.ts`, `views.ts`) | Keep the routing, host check and headers; read the body via `getArtifact(deps, id, version)` instead of the old repository call. |
| view-token module | Unchanged. Keep minting and verifying your own format; see "Compatibility". |
| publish-time validation | Can stay as the publish-time courtesy, or delegate to `validatePage`. Same limits (512 KB, same CDN hosts); keeping the existing one avoids changing agent-visible errors mid-migration. |
| registry and auth modules | Unchanged. Ownership still comes from the verified subject of the request. |

## The wiring

```ts
// artifacts/deps.ts  (new)
import { Pool } from 'pg';
import { createPostgresAdapter } from '@artifactkitdev/core/adapters/postgres';
import { nodeRuntime } from '@artifactkitdev/core';
import type { Deps } from '@artifactkitdev/core';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const adapter = createPostgresAdapter({
  query: (text, values) => pool.query(text, values as unknown[]),
});

export const artifactDeps: Deps = {
  store: adapter.store,
  bodies: adapter.bodies,
  comments: adapter.comments,
  runtime: nodeRuntime({
    secret: process.env.ARTIFACTS_VIEW_SECRET!,   // only used for share/view links if you adopt ours
    events: { publish: async (events) => { /* keep current logging, or telemetryEventSink() */ } },
  }),
};

export const artifactTools = createArtifactTools(artifactDeps, {
  auth: {
    name: 'delegated',
    // the server already authenticated; the principal is the tool's caller
    authenticate: async () => ({ id: /* subject from the request context */ 'unknown' }),
  },
});
```

Because the tool surface wants a `Principal`, the cleanest seam in your code is a tiny adapter that turns
the principal type you already have into one:

```ts
// tools.ts — one function, seven cases
const principal = (toolPrincipal: ToolPrincipal) => ({ id: toolPrincipal.sub });

const call = (name: string) => async (args: Record<string, unknown>, toolPrincipal: ToolPrincipal) =>
  artifactTools.call(name, args, { principal: principal(toolPrincipal) });
```

`artifactTools.call` returns `{ content: [{ type: 'text', text }] }` or `{ isError: true }`, which is
already the MCP result shape, so there is no translation layer.

## Data migration (one pass, reversible)

The example below reads from a blob store with `meta/` and `<id>/<version>.html` keys; adjust the reads
to your layout.

```ts
// scripts/migrate-artifacts-to-postgres.ts — run once, keep the old store read-only afterwards
const store = getStore({ name: 'artifacts', consistency: 'strong' });
for await (const { blobs } of store.list({ prefix: 'meta/' })) {
  const meta = JSON.parse(await (await store.get(blobs[0].key)).text());
  await pool.query(`insert into artifact_meta (...) values (...) on conflict (id) do nothing`, [...]);
  for (const version of meta.versions) {
    const html = await (await store.get(`${meta.id}/${version.version}.html`)).text();
    await pool.query(`insert into artifact_version (...) on conflict do nothing`, [...]);
  }
  if (meta.shareToken) await pool.query(`insert into artifact_share (token, artifact_id) values ($1,$2)`, [meta.shareToken, meta.id]);
}
```

Ids and share tokens are copied verbatim, so `/s/<token>` links that are already out in the world keep
working, and legacy 22-character ids are accepted by the domain (added for exactly this reason).

## Choosing which tools to mount

`createArtifactTools` and `registerArtifactTools` take three additive options, so a host does not need to wrap the
tool list or filter names itself:

```ts
import { createArtifactTools, TOOL_GROUPS } from '@artifactkitdev/core/mcp';

const tools = createArtifactTools(deps, {
  auth,
  // Only these tools. Unknown names throw at construction. Groups: read, comment, write, share, state, webhook.
  only: [...TOOL_GROUPS.read, ...TOOL_GROUPS.write, ...TOOL_GROUPS.share],
  // Or everything except these. `only` wins if both are given.
  // except: [...TOOL_GROUPS.webhook],
  // Do not list tools whose dependency is not wired here (webhook_*, artifact_state_*, artifact_data,
  // artifact_upload_url). Default false: they are listed and answer `unsupported`.
  hideUnwired: true,
});
```

`specs` and `call` apply the same selection. A tool that is not listed is refused in `call()` with the same
`invalid` / `Unknown tool: <name>` answer as a name that never existed, before authentication runs, so a client
cannot tell "not allowed here" from "not a tool". `TOOL_GROUPS` also names opt-in tools (`artifact_restore`,
`artifact_comment_add`, `artifact_comment_resolve`); they are listed only where the mount has opted in.
`artifact_upgrade` and `artifact_usage` belong to no group; name them directly.

## Shaping links, descriptions and results

Four more options let a host that wraps these tools today delete the wrapping. All are optional and default to
off: a mount that sets none of them answers byte for byte what it answered before they existed.

```ts
import { createArtifactTools, defaultUrlBuilder } from '@artifactkitdev/core/mcp';

const tools = createArtifactTools(deps, {
  auth,
  baseUrl: 'https://artifacts.example.com',

  // Where each link points. Any part you leave out keeps its default under `baseUrl`.
  urls: {
    view: (id, version) => `https://viewer.example.com/open/${id}${version ? `?v=${version}` : ''}`,
    share: (token) => `https://public.example.com/a/${token}`,
    upload: (scope, ticket) => `https://uploads.example.com/${scope}/${ticket}`,
  },

  // Adjust each tool's spec before it is listed: description text, trimmed schema properties.
  // Must return the same `name`; a renamed tool throws at construction.
  describe: (spec) => (spec.name === 'artifact_share' ? { ...spec, description: `${spec.description} Links never expire.` } : spec),

  // Result keys the kit knows and does not send by default. Appended after the existing keys.
  resultFields: { created: true, revoked: true, bytes: true, viewerUrl: true },

  // The last word on every result.
  responses: {
    success: ({ tool, principal, args, payload, meta }) => ({ ...payload, mine: meta ? meta.owner === principal.id : undefined }),
    failure: ({ tool, error, code }) => undefined,
  },
});
```

- **`urls`** takes `view(id, version?)`, `share(token)` and `upload(scope, ticket)`. The defaults are
  `${baseUrl}/v/${id}` (plus `?v=<version>` when a version is given), `${baseUrl}/s/${token}` and
  `${baseUrl}/api/artifacts/${scope}/upload/${ticket}`. `defaultUrlBuilder(baseUrl)` returns the defaults, to wrap
  one. The builders are called synchronously, once per link.
- **`describe`** runs once per listed tool, after `only` / `except` and the mount's own tailoring. It sees the
  final spec; the `name` must not change.
- **`resultFields`** turns on, individually: `created` (on `artifact_share`: this call minted the link, either
  first share or a rotation; `false` when it returned the live one), `revoked` (on `artifact_unshare`: there was
  a live link and this call killed it), `bytes` (on every artifact view: the size of the current version's HTML) and
  `viewerUrl` (on every artifact view: an alias of `url`, built by `urls.view`).
- **`responses.success`** receives `{ tool, principal, args, payload, meta?, notes }` and returns the payload to
  serialise (the same object or a new one; it may be async). `meta` is present when the call acted on one
  artifact (publish, update, get, share, unshare). It runs for every tool whose payload is an object, including
  `artifact_review`, whose summary is also its `structuredContent`; a bare `null` or an array is left alone. A
  throw from it is answered as a failure, like any other error.
- **`responses.failure`** receives `{ tool, error, code }` for every failure, including an unknown tool and a
  refused authentication. Return a `ToolResult` to replace the kit's answer, return `undefined` to keep it, or
  **throw** a host error: it propagates out of `call()` untouched, for a host whose server converts its own error
  type into wire errors. (The kit's own handler-level errors are still caught and passed to the hook; only what the
  hook throws escapes.)

`notes` is the page-policy notes the call produced (publish and update; an empty list for every other tool). `allowed` is
the set of actions the caller may take on `meta` (everything for its owner; `read` and `comment` as the host's policy
answered for anyone else), present when the call acted on one artifact; see [Visibility and read policy](visibility.md).

### Owner organisation

`Principal` takes an optional `org`. `artifact_publish` (and an `artifact_upload_url` publish, through the
redeeming request) records it as `ArtifactMeta.ownerOrg` when the store says it keeps it:

```ts
const adapter = createPostgresAdapter(pool, { keepsOwnerOrg: true });   // or createMemoryAdapter / createFsAdapter / createKvAdapter / createSupabaseAdapter
```

`keepsOwnerOrg` is a store flag (`StoreCapabilities.keepsOwnerOrg`), off unless the adapter is created with it.
A store that does not keep it **drops the organisation at publish, without error**: an organisation is advisory,
unlike a capability declaration, which is refused rather than lost. The kit never reads `ownerOrg` to authorise
anything; a host's own policy does. It is set once at publish and carried through every later version.

Memory, filesystem and Cloudflare KV keep the whole metadata record, so the flag is all they need. **Postgres and
Supabase need the `owner_org` column:** run the idempotent schema (`adapter.schema`, `SCHEMA_SQL` /
`SUPABASE_SCHEMA_SQL`) before enabling the flag; it adds a nullable `owner_org text` column, which no adapter
reads or writes unless created with `keepsOwnerOrg: true`, so an unmigrated deployment that does not set the flag
is unaffected. On Supabase, enabling the flag against a schema that has not been re-run would silently drop the
organisation (the old `artifactkit_put` ignores the extra key), so re-run the migration first.

## Letting a team read and comment

Reads and comments are owner-only by default. A host whose artifacts are team-readable passes an `ArtifactPolicy` in
`Deps` and, usually, a store that keeps `visibility`; the whole story, with the options, the per-tool table and the
store changes, is in [Visibility and read policy](visibility.md).

## Compatibility notes

- **Ids.** artifactkit mints `art_` + 16 base36; it *accepts* a 22-character base64url form, so no key
  rewriting. New artifacts can keep using your generator if you prefer; the domain treats ids as opaque.
- **View tokens.** If your server already signs view tokens in its own format (for example
  `b64url(JSON{id,exp}).b64url(HMAC(domain-separator + payload))`), it will differ from artifactkit's
  (`v1.<id>.<exp>.<hex>`). Do not switch if anything else verifies your format: keep minting and
  verifying yours. artifactkit's signer stays unused. If you ever want one implementation, add a
  `TokenSigner` that implements your scheme; the port is three lines.
- **Share tokens.** Both are 43-character base64url. Same pattern, same guarantees.
- **Page contract.** Same 512 KB, same CDN allowlist, same CSP. Porting the old validator is optional and
  should land *after* the store swap so agent-visible errors do not change in the same release.

## Order of work, with rollback at each step

1. **Schema only.** Apply `SCHEMA_SQL` (exported by the adapter) to the application's database. Nothing
   reads it.
2. **Copy.** Run the migration; verify counts: `select count(*) from artifact_meta` equals the old
   store's `meta/` listing, and every artifact reads back with the same byte length.
3. **Read path.** Point the serving code at `getArtifact`. Rollback: flip an env flag back to the old
   read path for one release.
4. **Write path.** Point the tool handlers at the use cases. Rollback: the old store is still there,
   untouched, until step 5.
5. **Delete.** Remove the old repository modules and the old store's dependency, and drop the old store
   after a week of clean reads.

## What this unlocks immediately

- `comment_thread` and `comment` are in the same schema, so comments are a registry addition, not a
  second system.
- The version guard becomes `update artifact_meta set version = $n where id = $1 and version = $m` —
  no etag reconciliation, and it holds across instances.
- Telemetry is an `EventSink` away: `telemetryEventSink(posthogTelemetry(...))` and every publish is
  counted without touching a use case.
