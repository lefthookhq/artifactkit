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

Provides `ArtifactStore`, `BodyStore`, `CommentStore` and, for the ADR 0007 runtime, `GrantStore` (`adapter.grants`)
and `DocStore` (`adapter.docs`); wire the last two as `deps.caps = { grants: adapter.grants, docs: adapter.docs }`.
The optional collaboration ports (`adapter.state`, `adapter.access`, `adapter.leads`, `adapter.analytics`) need the
additive collaboration and analytics migrations below. Schema v3 adds an ordered activity log. The REST capability routes discover the log on the adapter store. Pages using `db.collection(...).onSnapshot(...)` can receive changes from other viewers without changing page code. Capabilities are
all true, because each write is one RPC and therefore one transaction, and the artifact store keeps the page's
runtime declaration (`capabilities`, `contract`). How the grant and document stores work, what to run when upgrading
an existing install (including the exact order alongside the collaboration schema), and how to roll back:
[native-stores.md](native-stores.md).

The core commits each operation through the optional `ArtifactStore.putWithBodies` method. Its body
bundle stays paired with that operation's metadata through the atomic RPC, so concurrent updates can
safely share an adapter instance. Metadata-only operations pass an empty body bundle and cannot flush
another operation's staged body. Reads return committed database bodies only.

The low-level `bodies.put` + `store.put` staging protocol remains available for existing sequential
callers. Do not interleave that protocol across operations; use `putWithBodies` or the core use cases
for concurrent writes.

## What the migration creates

`SUPABASE_SCHEMA_SQL` (also `adapter.schema`) is idempotent and creates:

- a private schema `artifactkit` with tables for artifacts, shares, comments, grants, documents and activity, **not** exposed through the Data API, RLS enabled
  on all of them with no policies, and no privileges for `anon` or `authenticated`;
- narrow `public.artifactkit_*` functions for artifact storage, capabilities and the activity cursor (see `SUPABASE_CORE_RPC_NAMES`), all `SECURITY INVOKER` with an empty
  `search_path`, each doing one thing the ports need. None takes SQL text. Internal helpers live in the private
  `artifactkit` schema and are not callable by API roles;
- explicit `revoke ... from public, anon, authenticated` and `grant execute ... to service_role` on every
  function, and `grant ... to service_role` on the tables.

`artifactkit_put` writes the metadata, enforces the expected version (`create` / `cas` / `replace`) and
inserts the new version bodies in one call (and, since ADR 0007, the page's declaration: a caller that does not send it
leaves the stored one alone). A stale write returns a conflict and changes nothing; a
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

The schema is additive across releases. The release that adds agent-authored comments (ADR 0010) adds a nullable
`artifactkit.comment.origin jsonb` column and updates `artifactkit_get_thread` and `artifactkit_put_thread`. Re-run
`SUPABASE_SCHEMA_SQL` before turning on `agentComments`: an older `artifactkit_put_thread` ignores the field, so an
origin would be dropped without an error. The runtime schema version is unchanged, since the feature is opt-in.

## Tests

`tests/supabase.test.ts` and the shared conformance suite run the real SQL in PGlite (Postgres in
WASM), calling each RPC as `service_role`, and check `anon`/`authenticated` are refused. They cover
version conflicts, rollback on a failed body write, comments, share/delete, and the permission model.
PGlite serialises statements, so these show the guard is correct, not behaviour under a real
multi-connection load.

## Suggested edits

Re-run `SUPABASE_SCHEMA_SQL`, then create the adapter with `{ keepsSuggestions: true }`. See
[The suggestion column](native-stores.md#the-suggestion-column-adr-0016).

## Optional collaboration and analytics migrations

For persistent artifact state, link access settings, the `LeadStore` port and view analytics, apply
`SUPABASE_COLLABORATION_SCHEMA_SQL` and then `SUPABASE_ANALYTICS_SCHEMA_SQL` **after** `SUPABASE_SCHEMA_SQL`
(which already includes the ADR 0007 native stores), then wire the adapter's `state`, `access`, `leads` and
`analytics` ports as needed. `adapter.schema` is exactly those three in that order, for new installs. The exact
operator order for an existing install, and why it is safe, is in [native-stores.md](native-stores.md#applying-it-next-to-the-collaboration-schema).
See [collaboration.md](collaboration.md). These tables and RPCs keep the same service-role-only model: the
collaboration migration adds `artifact_state`, `artifact_access` and `artifact_lead` (11 tables in all once the
analytics `artifact_view` is applied) and the RPCs `artifactkit_state`, `artifactkit_access` and
`artifactkit_leads`; analytics adds `artifactkit_record_view` and `artifactkit_analytics`.

## Upgrade an existing runtime v2 installation to live updates

Back up the artifact schema and data first. Apply `SUPABASE_EVENT_SCHEMA_SQL` from
`@artifactkitdev/core/adapters/supabase` to add the private activity table and three service-role
RPCs. After those definitions succeed, replace `public.artifactkit_schema_version()` with a
`security invoker`, `stable` SQL function returning `3` (empty search path), retaining its
service-role-only execution grants. Notify PostgREST with `notify pgrst, 'reload schema'`.
Run these steps in one transaction so schema version 3 never advertises incomplete event support.

This upgrade preserves existing artifact, runtime, collaboration, analytics and upload-ticket
tables and their data. Do not rerun a host's historical base migration over newer runtime RPCs.
Fresh installations can continue to use `SUPABASE_SCHEMA_SQL`, which includes these definitions.
