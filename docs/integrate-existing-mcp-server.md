# Combining artifactkit's use cases into internal-mcp

Short version: internal-mcp keeps its server, its OAuth, its view tokens and its routing. What changes
is *which code answers* the artifact tools and *which store* holds the pages. artifactkit contributes
the domain, the use cases and a Postgres adapter; nothing else of it is used internally.

## First, a correction on storage

Artifacts in `apps/internal-mcp` are **not** on Postgres. `@netlify/blobs` is that app's only storage
dependency (`apps/internal-mcp/package.json`), and `serve.ts` / `tools.ts` both build
`createBlobsArtifactRepository()` from it. There is no `PrismaClient` anywhere in
`apps/internal-mcp/src`.

The Postgres/Supabase+Prisma story is `apps/admin-dashboard`, a different app and a different
database concern. Its only model with "artifact" in the name is `ScorecardEvidenceArtifact`
(`evidence_artifacts`), which is unrelated to HTML artifacts. So the Blobs adapter I mentioned was
not an assumption — it is what the code does today. It is also the wrong destination, which is why
this page proposes Postgres instead.

Netlify Blobs is not weak, for the record: v10 has conditional writes (`onlyIfNew`, `onlyIfMatch`)
over etags, and the current repository uses them. It simply cannot participate in the things the
rest of this work needs — comment threads joined to staff users, RLS, moderation queries, one backup
story next to the app's other data.

## What changes, file by file

| In `apps/internal-mcp` | Becomes |
|---|---|
| `src/artifacts/tools.ts` | The tool handlers stay, but each one calls `publishArtifact`, `updateArtifact`, `getArtifact`, `listArtifacts`, `shareArtifact`, `unshareArtifact`, `deleteArtifact` from `artifactkit`. Names, schemas and descriptions unchanged, so no agent config changes. |
| `src/artifacts/repository.ts`, `blobs-repository.ts` | Deleted. Replaced by `createPostgresAdapter(pool)` (or a Supabase-flavoured pool) sharing the admin database. |
| `src/artifacts/serve.ts`, `views.ts` | Keep the routing, host check and headers; read the body via `getArtifact(deps, id, version)` instead of `repo.getHtml(key)`. |
| `src/artifacts/view-token.ts` | Unchanged. Keep minting and verifying their own format — see "Compatibility". |
| `src/artifacts/validate.ts` | Can stay as the publish-time courtesy, or delegate to `validatePage`. Same limits (512 KB, same CDN hosts); keeping the existing one avoids changing agent-visible errors mid-migration. |
| `src/registry/*`, `src/auth/*` | Unchanged. Ownership still comes from the verified `sub`. |

## The wiring

```ts
// apps/internal-mcp/src/artifacts/deps.ts  (new)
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
    // internal-mcp already authenticated; the principal is the tool's caller
    authenticate: async () => ({ id: /* principal.sub from the request context */ 'unknown' }),
  },
});
```

Because the tool surface wants a `Principal`, the cleanest seam in your code is a tiny adapter that
turns the existing `ToolPrincipal` into one:

```ts
// tools.ts — one function, seven cases
const principal = (toolPrincipal: ToolPrincipal) => ({ id: toolPrincipal.sub });

const call = (name: string) => async (args: Record<string, unknown>, toolPrincipal: ToolPrincipal) =>
  artifactTools.call(name, args, { principal: principal(toolPrincipal) });
```

`artifactTools.call` returns `{ content: [{ type: 'text', text }] }` or `{ isError: true }`, which is
already the MCP result shape — no translation layer.

## Data migration (one pass, reversible)

```ts
// scripts/migrate-artifacts-to-postgres.ts — run once, keep the Blobs store read-only afterwards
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
working, and the legacy 22-character ids are accepted by the domain (added for exactly this reason).

## Compatibility notes

- **Ids.** artifactkit mints `art_` + 16 base36; it *accepts* your 22-character base64url form, so no
  key rewriting. New artifacts can keep using your generator if you prefer — the domain treats ids as
  opaque.
- **View tokens.** Your format (`b64url(JSON{id,exp}).b64url(HMAC("lh-artifact-view.v1."+payload))`)
  differs from artifactkit's (`v1.<id>.<exp>.<hex>`). Do not switch: keep minting and verifying yours,
  because `apps/admin-dashboard` has a duplicated copy pinned by a shared test vector. artifactkit's
  signer stays unused internally. If you ever want one implementation, add a `TokenSigner` that
  implements your scheme — the port is three lines.
- **Share tokens.** Both are 43-character base64url. Same pattern, same guarantees.
- **Page contract.** Same 512 KB, same CDN allowlist, same CSP. The port of `validate.ts` is optional
  and should land *after* the store swap so agent-visible errors do not change in the same release.

## Order of work, with rollback at each step

1. **Schema only.** Apply `SCHEMA_SQL` (exported by the adapter) to the app's database. Nothing reads it.
2. **Copy.** Run the migration; verify counts: `select count(*) from artifact_meta` equals the Blobs
   `meta/` listing, and every artifact reads back with the same byte length.
3. **Read path.** Point `serve.ts` at `getArtifact`. Rollback: flip an env flag back to the Blobs read
   path for one release.
4. **Write path.** Point the tool handlers at the use cases. Rollback: the Blobs store is still there,
   untouched, until step 5.
5. **Delete.** Remove `repository.ts`, `blobs-repository.ts` and the `@netlify/blobs` dependency, and
   drop the Blobs store after a week of clean reads.

## What this unlocks immediately

- `comment_thread` and `comment` are in the same schema, so comments are a registry addition, not a
  second system.
- The version guard becomes `update artifact_meta set version = $n where id = $1 and version = $m` —
  no etag reconciliation, and it holds across instances.
- Telemetry is an `EventSink` away: `telemetryEventSink(posthogTelemetry(...))` and every publish is
  counted without touching a use case.
