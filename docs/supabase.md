# Supabase adapter

`artifactkit/adapters/supabase` runs artifactkit on an existing Supabase project through the Data
API (PostgREST). No direct database connection, no `pg`, and no SDK dependency: you inject a client
that has `rpc(name, args)` — a `@supabase/supabase-js` **service-role** client satisfies it as is.

```ts
import { createClient } from '@supabase/supabase-js';
import { createSupabaseAdapter } from '@artifactkitdev/core/adapters/supabase';

const adapter = createSupabaseAdapter(
  createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } }),
);
const deps = { store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, runtime };
```

Provides `ArtifactStore`, `BodyStore` and `CommentStore`. Optional collaboration ports add state, access and leads after the additive migration below. The event log is not part of this adapter. Capabilities are all true, because each write is one
RPC and therefore one transaction.

The core commits each operation through the optional `ArtifactStore.putWithBodies` method. Its body
bundle stays paired with that operation's metadata through the atomic RPC, so concurrent updates can
safely share an adapter instance. Metadata-only operations pass an empty body bundle and cannot flush
another operation's staged body. Reads return committed database bodies only.

The low-level `bodies.put` + `store.put` staging protocol remains available for existing sequential
callers. Do not interleave that protocol across operations; use `putWithBodies` or the core use cases
for concurrent writes.

## What the migration creates

`SUPABASE_SCHEMA_SQL` (also `adapter.schema`) is idempotent and creates:

- a private schema `artifactkit` with five tables, **not** exposed through the Data API, RLS enabled
  on all of them with no policies, and no privileges for `anon` or `authenticated`;
- twelve narrow `public.artifactkit_*` functions (`SUPABASE_RPC_NAMES`), all `SECURITY INVOKER` with an
  empty `search_path`, each doing one thing the ports need. None takes SQL text;
- explicit `revoke ... from public, anon, authenticated` and `grant execute ... to service_role` on every
  function, and `grant ... to service_role` on the tables.

`artifactkit_put` writes the metadata, enforces the expected version (`create` / `cas` / `replace`) and
inserts the new version bodies in one call. A stale write returns a conflict and changes nothing; a
failure while storing a body rolls the metadata write back.

## One-time setup needs a privileged connection

The Data API cannot run DDL, so the service-role key cannot install this. That key is a *runtime*
credential; installing needs a *management* credential, any one of:

- the Supabase SQL editor (paste the SQL);
- `supabase db push` / a migration file, with the CLI linked to the project;
- the direct Postgres connection string (database password) with `psql -f`;
- the Management API (`POST /v1/projects/{ref}/database/query`) with a **personal access token** (`sbp_…`),
  which belongs to the account, not the project.

After that, runtime needs only the project URL and the service-role key.

```sh
node --input-type=module -e "import('@artifactkitdev/core/adapters/supabase').then(m => console.log(m.SUPABASE_SCHEMA_SQL))" > artifactkit.sql
```

If the RPCs are missing, calls fail with `artifactkit schema is not installed`.

## Tests

`tests/supabase.test.ts` and the shared conformance suite run the real SQL in PGlite (Postgres in
WASM), calling each RPC as `service_role`, and check `anon`/`authenticated` are refused. They cover
version conflicts, rollback on a failed body write, comments, share/delete, and the permission model.
PGlite serialises statements, so these show the guard is correct, not behaviour under a real
multi-connection load.

## Optional collaboration migration

For persistent artifact state, link access settings, and the existing `LeadStore` port, apply
`SUPABASE_COLLABORATION_SCHEMA_SQL` after the base schema, then wire the adapter's `state`, `access`,
and `leads` ports as needed. `adapter.schema` includes both migrations for new installs. See
[collaboration.md](collaboration.md). These tables and RPCs keep the same service-role-only model.
