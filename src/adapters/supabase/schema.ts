/**
 * The Supabase adapter's schema and RPCs. Idempotent: run it as often as you like.
 *
 * Shape of the design:
 *  - Tables live in a private schema, `artifactkit`, which is NOT exposed through the Data API and
 *    has no privileges for `anon` or `authenticated`. RLS is enabled on every table (no policies), so
 *    even a mis-grant would read as "no rows".
 *  - The only door in is a set of narrow RPCs in `public`, named `artifactkit_*`. Each does one
 *    thing the ArtifactStore / BodyStore / CommentStore ports need. None accepts SQL text.
 *  - Every function is SECURITY INVOKER with an empty search_path, executable by `service_role`
 *    only. The privilege to touch the tables is granted to `service_role` explicitly.
 *  - `artifactkit_put` writes the metadata row and the new version bodies in one function call,
 *    i.e. one transaction: a version guard that cannot race, and no row that points at no body.
 *
 * Running this needs a privileged connection (SQL editor, `supabase db push`, the direct database
 * URL, or the Management API with a personal access token). The service-role key can NOT run it:
 * the Data API has no way to execute DDL.
 */

import { RUNTIME_ENTRY_NAMES, SUPABASE_DIALECT, runtimeSchemaSql } from '../sql/runtime-schema.ts';

import { SUPABASE_EVENT_RPC_NAMES, SUPABASE_EVENT_SCHEMA_SQL } from './events.ts';

const BASE_SQL = `
-- artifactkit: Supabase adapter schema (idempotent)

create schema if not exists artifactkit;
revoke all on schema artifactkit from public, anon, authenticated;
grant usage on schema artifactkit to service_role;

create table if not exists artifactkit.artifact_meta (
  id           text primary key,
  title        text not null,
  description  text not null default '',
  owner        text not null,
  version      integer not null,
  share_token  text,
  created_at   timestamptz not null,
  updated_at   timestamptz not null
);
-- ADR 0007: the runtime declaration a page published (nullable: older rows have none).
alter table artifactkit.artifact_meta add column if not exists capabilities jsonb;
alter table artifactkit.artifact_meta add column if not exists contract text;
-- The passphrase on the share link, as a one-way hash (application/share-password.ts).
alter table artifactkit.artifact_meta add column if not exists share_password_hash text;
-- ADR 0011: the publisher's organisation, advisory metadata for the host's own policy (nullable; written at
-- create only, and read back only by an adapter created with { keepsOwnerOrg: true }).
alter table artifactkit.artifact_meta add column if not exists owner_org text;
-- ADR 0011: who may see the artifact beyond its owner ('team'; null reads as private). Nullable, written on every
-- put that carries the key, and read back only by an adapter created with { keepsVisibility: true }.
alter table artifactkit.artifact_meta add column if not exists visibility text;
create unique index if not exists artifact_meta_share_token
  on artifactkit.artifact_meta (share_token) where share_token is not null;
create index if not exists artifact_meta_owner
  on artifactkit.artifact_meta (owner, updated_at desc);

create table if not exists artifactkit.artifact_version (
  artifact_id  text not null,
  version      integer not null,
  body         text not null,
  bytes        integer not null,
  created_by   text not null,
  created_at   timestamptz not null,
  primary key (artifact_id, version)
);

create table if not exists artifactkit.artifact_share (
  token        text primary key,
  artifact_id  text not null references artifactkit.artifact_meta(id) on delete cascade
);

create table if not exists artifactkit.comment_thread (
  id           text primary key,
  artifact_id  text not null,
  version      integer not null,
  anchor_id    text,
  anchor_text  text,
  status       text not null default 'open',
  created_at   timestamptz not null,
  resolved_at  timestamptz
);
create index if not exists comment_thread_artifact
  on artifactkit.comment_thread (artifact_id, created_at);

create table if not exists artifactkit.comment (
  id           text primary key,
  thread_id    text not null references artifactkit.comment_thread(id) on delete cascade,
  author_id    text,
  author_name  text not null,
  body         text not null,
  created_at   timestamptz not null
);
create index if not exists comment_thread_id on artifactkit.comment (thread_id, created_at);

-- ADR 0010: declared origin of an agent-authored comment. Nullable jsonb; null for every earlier comment.
alter table artifactkit.comment add column if not exists origin jsonb;

-- ADR 0016: the edit a comment proposes, and what became of it. Nullable; null for every ordinary comment. Written
-- only by a put that carries the key, and read back only by an adapter created with { keepsSuggestions: true }.
alter table artifactkit.comment add column if not exists suggestion jsonb;

alter table artifactkit.artifact_meta   enable row level security;
alter table artifactkit.artifact_version enable row level security;
alter table artifactkit.artifact_share  enable row level security;
alter table artifactkit.comment_thread  enable row level security;
alter table artifactkit.comment         enable row level security;

revoke all on all tables in schema artifactkit from public, anon, authenticated;
grant select, insert, update, delete on
  artifactkit.artifact_meta, artifactkit.artifact_version, artifactkit.artifact_share,
  artifactkit.comment_thread, artifactkit.comment
  to service_role;

-- One artifact as jsonb: the metadata row plus its version list.
create or replace function public.artifactkit_get(p_id text)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $fn$
  select jsonb_build_object(
    'id', m.id, 'title', m.title, 'description', m.description, 'owner', m.owner,
    'version', m.version, 'share_token', m.share_token,
    'created_at', m.created_at, 'updated_at', m.updated_at,
    'capabilities', m.capabilities, 'contract', m.contract, 'share_password_hash', m.share_password_hash,
    'owner_org', m.owner_org, 'visibility', m.visibility,
    'versions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'version', v.version, 'bytes', v.bytes, 'created_by', v.created_by, 'created_at', v.created_at
      ) order by v.version)
      from artifactkit.artifact_version v where v.artifact_id = m.id
    ), '[]'::jsonb)
  )
  from artifactkit.artifact_meta m where m.id = p_id
$fn$;

-- The owner's artifacts, newest first, in one round trip.
create or replace function public.artifactkit_list(p_owner text, p_limit integer default 50)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $fn$
  select coalesce(jsonb_agg(public.artifactkit_get(t.id) order by t.updated_at desc), '[]'::jsonb)
  from (
    select id, updated_at from artifactkit.artifact_meta
     where owner = p_owner order by updated_at desc limit greatest(p_limit, 0)
  ) t
$fn$;

-- The owner's artifacts plus every team artifact (ADR 0011), newest change first, with the count of everything that
-- matched. p_use_org is true only for an adapter that keeps the owner organisation: then an artifact that records
-- one is listed only for a caller of that organisation, and one that records none is listed for any.
create or replace function public.artifactkit_list_visible(
  p_owner text, p_org text default null, p_limit integer default 50, p_use_org boolean default false
)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $fn$
  with matched as (
    select id, updated_at from artifactkit.artifact_meta
     where owner = p_owner
        or (visibility = 'team' and (not p_use_org or owner_org is null or owner_org = p_org))
  )
  select jsonb_build_object(
    'total', (select count(*) from matched),
    'items', coalesce((
      select jsonb_agg(public.artifactkit_get(t.id) order by t.updated_at desc)
        from (select id, updated_at from matched order by updated_at desc limit greatest(p_limit, 0)) t
    ), '[]'::jsonb)
  )
$fn$;

-- Write metadata and the new version bodies in one transaction.
--   p_mode 'create'  : insert, refuse if the id exists
--   p_mode 'cas'     : update only if the stored version is p_expect_version
--   p_mode 'replace' : update unconditionally (share/unshare, which do not bump the version)
-- Returns {"ok":true} or {"ok":false,"code":"exists"|"not_found"|"stale","currentVersion":n}.
-- A real error (for example a body that cannot be stored) raises and rolls the whole call back.
create or replace function public.artifactkit_put(
  p_meta jsonb,
  p_mode text,
  p_expect_version integer default null,
  p_versions jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_id text := p_meta->>'id';
  v_rows integer;
  v_current integer;
  v_entry jsonb;
begin
  if p_mode = 'create' then
    insert into artifactkit.artifact_meta (id, title, description, owner, version, share_token, created_at, updated_at, capabilities, contract, share_password_hash, owner_org, visibility)
    values (v_id, p_meta->>'title', coalesce(p_meta->>'description', ''), p_meta->>'owner',
            (p_meta->>'version')::integer, p_meta->>'share_token',
            (p_meta->>'created_at')::timestamptz, (p_meta->>'updated_at')::timestamptz,
            nullif(p_meta->'capabilities', 'null'::jsonb), p_meta->>'contract', p_meta->>'share_password_hash',
            nullif(p_meta->>'owner_org', ''), nullif(p_meta->>'visibility', ''))
    on conflict (id) do nothing;
    get diagnostics v_rows = row_count;
    if v_rows = 0 then return jsonb_build_object('ok', false, 'code', 'exists'); end if;
  elsif p_mode = 'cas' or p_mode = 'replace' then
    update artifactkit.artifact_meta
       set title = p_meta->>'title', description = coalesce(p_meta->>'description', ''),
           version = (p_meta->>'version')::integer, share_token = p_meta->>'share_token',
           updated_at = (p_meta->>'updated_at')::timestamptz,
           -- A caller that does not send the key (an adapter from before ADR 0007) leaves the
           -- stored declaration alone; one that sends null clears it.
           capabilities = case when p_meta ? 'capabilities' then nullif(p_meta->'capabilities', 'null'::jsonb) else capabilities end,
           contract = case when p_meta ? 'contract' then p_meta->>'contract' else contract end,
           share_password_hash = case when p_meta ? 'share_password_hash' then nullif(p_meta->>'share_password_hash', '') else share_password_hash end,
           visibility = case when p_meta ? 'visibility' then nullif(p_meta->>'visibility', '') else visibility end
     where id = v_id and (p_mode = 'replace' or version = p_expect_version);
    get diagnostics v_rows = row_count;
    if v_rows = 0 then
      select version into v_current from artifactkit.artifact_meta where id = v_id;
      if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
      return jsonb_build_object('ok', false, 'code', 'stale', 'currentVersion', v_current);
    end if;
  else
    raise exception 'artifactkit_put: unknown mode %', p_mode;
  end if;

  for v_entry in select * from jsonb_array_elements(p_versions) loop
    insert into artifactkit.artifact_version (artifact_id, version, body, bytes, created_by, created_at)
    values (v_id, (v_entry->>'version')::integer, v_entry->>'body', (v_entry->>'bytes')::integer,
            v_entry->>'created_by', (v_entry->>'created_at')::timestamptz)
    on conflict (artifact_id, version) do update set body = excluded.body, bytes = excluded.bytes;
  end loop;

  return jsonb_build_object('ok', true);
end
$fn$;

create or replace function public.artifactkit_remove(p_id text)
returns void
language sql
security invoker
set search_path = ''
as $fn$
  delete from artifactkit.comment_thread where artifact_id = p_id;
  delete from artifactkit.artifact_meta where id = p_id;
$fn$;

create or replace function public.artifactkit_remove_bodies(p_id text)
returns integer
language sql
security invoker
set search_path = ''
as $fn$
  with gone as (delete from artifactkit.artifact_version where artifact_id = p_id returning 1)
  select count(*)::integer from gone
$fn$;

create or replace function public.artifactkit_get_body(p_id text, p_version integer)
returns text
language sql
stable
security invoker
set search_path = ''
as $fn$
  select body from artifactkit.artifact_version where artifact_id = p_id and version = p_version
$fn$;

create or replace function public.artifactkit_put_share(p_token text, p_id text)
returns void
language sql
security invoker
set search_path = ''
as $fn$
  insert into artifactkit.artifact_share (token, artifact_id) values (p_token, p_id)
  on conflict (token) do update set artifact_id = excluded.artifact_id
$fn$;

create or replace function public.artifactkit_resolve_share(p_token text)
returns text
language sql
stable
security invoker
set search_path = ''
as $fn$
  select artifact_id from artifactkit.artifact_share where token = p_token
$fn$;

create or replace function public.artifactkit_remove_share(p_token text)
returns void
language sql
security invoker
set search_path = ''
as $fn$
  delete from artifactkit.artifact_share where token = p_token
$fn$;

create or replace function public.artifactkit_get_thread(p_id text)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $fn$
  select jsonb_build_object(
    'id', t.id, 'artifact_id', t.artifact_id, 'version', t.version, 'anchor_id', t.anchor_id,
    'anchor_text', t.anchor_text, 'status', t.status, 'created_at', t.created_at, 'resolved_at', t.resolved_at,
    'comments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', c.id, 'author_id', c.author_id, 'author_name', c.author_name, 'body', c.body, 'origin', c.origin, 'suggestion', c.suggestion, 'created_at', c.created_at
      ) order by c.created_at, c.id)
      from artifactkit.comment c where c.thread_id = t.id
    ), '[]'::jsonb)
  )
  from artifactkit.comment_thread t where t.id = p_id
$fn$;

create or replace function public.artifactkit_list_threads(p_artifact_id text)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $fn$
  select coalesce(jsonb_agg(public.artifactkit_get_thread(t.id) order by t.created_at, t.id), '[]'::jsonb)
  from artifactkit.comment_thread t where t.artifact_id = p_artifact_id
$fn$;

-- Answers only where the suggestion column and the functions that carry it are installed, so the adapter can tell.
create or replace function public.artifactkit_keeps_suggestions()
returns boolean
language sql
immutable
security invoker
set search_path = ''
as $fn$
  select true
$fn$;

-- Upsert a thread's status and add any new comments, atomically. A stored comment never changes, with one exception:
-- a pending suggestion takes its outcome, once.
create or replace function public.artifactkit_put_thread(p_thread jsonb)
returns void
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_comment jsonb;
begin
  insert into artifactkit.comment_thread (id, artifact_id, version, anchor_id, anchor_text, status, created_at, resolved_at)
  values (p_thread->>'id', p_thread->>'artifact_id', (p_thread->>'version')::integer, p_thread->>'anchor_id',
          p_thread->>'anchor_text', coalesce(p_thread->>'status', 'open'),
          (p_thread->>'created_at')::timestamptz, (p_thread->>'resolved_at')::timestamptz)
  on conflict (id) do update set status = excluded.status, resolved_at = excluded.resolved_at;

  for v_comment in select * from jsonb_array_elements(coalesce(p_thread->'comments', '[]'::jsonb)) loop
    insert into artifactkit.comment (id, thread_id, author_id, author_name, body, origin, suggestion, created_at)
    values (v_comment->>'id', p_thread->>'id', v_comment->>'author_id', v_comment->>'author_name',
            v_comment->>'body', nullif(v_comment->'origin', 'null'::jsonb), nullif(v_comment->'suggestion', 'null'::jsonb),
            (v_comment->>'created_at')::timestamptz)
    on conflict (id) do update set suggestion = excluded.suggestion
      where artifactkit.comment.suggestion->>'status' = 'pending' and excluded.suggestion is not null;
  end loop;
end
$fn$;

-- Explicit grants: nobody but service_role may call these.
revoke all on function public.artifactkit_get(text)                           from public, anon, authenticated;
revoke all on function public.artifactkit_list(text, integer)                 from public, anon, authenticated;
revoke all on function public.artifactkit_list_visible(text, text, integer, boolean) from public, anon, authenticated;
revoke all on function public.artifactkit_put(jsonb, text, integer, jsonb)    from public, anon, authenticated;
revoke all on function public.artifactkit_remove(text)                        from public, anon, authenticated;
revoke all on function public.artifactkit_remove_bodies(text)                 from public, anon, authenticated;
revoke all on function public.artifactkit_get_body(text, integer)             from public, anon, authenticated;
revoke all on function public.artifactkit_put_share(text, text)               from public, anon, authenticated;
revoke all on function public.artifactkit_resolve_share(text)                 from public, anon, authenticated;
revoke all on function public.artifactkit_remove_share(text)                  from public, anon, authenticated;
revoke all on function public.artifactkit_get_thread(text)                    from public, anon, authenticated;
revoke all on function public.artifactkit_list_threads(text)                  from public, anon, authenticated;
revoke all on function public.artifactkit_keeps_suggestions()                 from public, anon, authenticated;
revoke all on function public.artifactkit_put_thread(jsonb)                   from public, anon, authenticated;

grant execute on function public.artifactkit_get(text)                        to service_role;
grant execute on function public.artifactkit_list(text, integer)              to service_role;
grant execute on function public.artifactkit_list_visible(text, text, integer, boolean) to service_role;
grant execute on function public.artifactkit_put(jsonb, text, integer, jsonb) to service_role;
grant execute on function public.artifactkit_remove(text)                     to service_role;
grant execute on function public.artifactkit_remove_bodies(text)              to service_role;
grant execute on function public.artifactkit_get_body(text, integer)          to service_role;
grant execute on function public.artifactkit_put_share(text, text)            to service_role;
grant execute on function public.artifactkit_resolve_share(text)              to service_role;
grant execute on function public.artifactkit_remove_share(text)               to service_role;
grant execute on function public.artifactkit_get_thread(text)                 to service_role;
grant execute on function public.artifactkit_list_threads(text)               to service_role;
grant execute on function public.artifactkit_keeps_suggestions()              to service_role;
grant execute on function public.artifactkit_put_thread(jsonb)                to service_role;
`;

/**
 * The whole migration: the original artifact tables and RPCs, then grants and documents for the
 * ADR 0007 runtime (rendered from the same definitions the Postgres adapter uses), then the
 * PostgREST reload so the new functions are callable at once.
 */
export const SUPABASE_SCHEMA_SQL = `${BASE_SQL}
${runtimeSchemaSql(SUPABASE_DIALECT)}
${SUPABASE_EVENT_SCHEMA_SQL}

-- PostgREST caches the function list; ask it to reload so the RPCs are callable immediately.
notify pgrst, 'reload schema';
`;

/**
 * The RPCs `SUPABASE_SCHEMA_SQL` itself defines: the base artifact surface plus the ADR 0007 native
 * stores. The collaboration and analytics migrations add the rest (`SUPABASE_RPC_NAMES`).
 */
export const SUPABASE_CORE_RPC_NAMES = [
  'artifactkit_get',
  'artifactkit_list',
  'artifactkit_list_visible',
  'artifactkit_put',
  'artifactkit_remove',
  'artifactkit_remove_bodies',
  'artifactkit_get_body',
  'artifactkit_put_share',
  'artifactkit_resolve_share',
  'artifactkit_remove_share',
  'artifactkit_get_thread',
  'artifactkit_list_threads',
  'artifactkit_put_thread',
  'artifactkit_keeps_suggestions',
  ...RUNTIME_ENTRY_NAMES,
  ...SUPABASE_EVENT_RPC_NAMES,
] as const;

/**
 * The RPC names the adapter calls, for tests and for anyone auditing what it can reach: everything
 * `adapter.schema` installs (core, then the collaboration migration, then analytics).
 */
export const SUPABASE_RPC_NAMES = [
  'artifactkit_record_view',
  'artifactkit_analytics',
  'artifactkit_state',
  'artifactkit_access',
  'artifactkit_access_remove_person',
  'artifactkit_leads',
  'artifactkit_upload_ticket',
  ...SUPABASE_CORE_RPC_NAMES,
] as const;
