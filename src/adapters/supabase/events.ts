import { createEventService, type EventService, type SinceInput } from '../../application/events.ts';
import type { EventRecord } from '../../domain/events.ts';
import type { EventLog } from '../../ports/index.ts';
import type { RpcCall } from '../sql/rpc-stores.ts';

export const SUPABASE_EVENT_RPC_NAMES = [
  'artifactkit_append_events', 'artifactkit_read_events', 'artifactkit_write_events',
] as const;

// Separate plans for an artifact cursor and a global webhook cursor. A parameterized OR
// could otherwise scan the global sequence looking for an infrequently updated artifact.
function eventPage(scope: 'artifact' | 'global') {
  return `select coalesce(jsonb_agg(to_jsonb(page) order by page.seq), '[]'::jsonb)
    from (select seq, artifact_id as "artifactId", event, at from artifactkit.artifact_events
          where seq > p_after ${scope === 'artifact' ? 'and artifact_id = p_artifact_id' : ''}
          order by seq limit greatest(0, p_limit)) page`;
}

/** Name the write itself: the operation and its outbox records commit in one PostgREST call. */
export const SUPABASE_EVENT_SCHEMA_SQL = `
create table if not exists artifactkit.artifact_events (
  seq bigserial primary key,
  artifact_id text not null,
  event jsonb not null check (jsonb_typeof(event) = 'object' and event ? 'type' and event ? 'id' and event->>'id' is not distinct from artifact_id),
  at timestamptz not null
);
create index if not exists artifact_events_artifact_seq on artifactkit.artifact_events(artifact_id, seq);
alter table artifactkit.artifact_events enable row level security;
revoke all on artifactkit.artifact_events from public, anon, authenticated;
revoke all on sequence artifactkit.artifact_events_seq_seq from public, anon, authenticated;
grant select, insert on artifactkit.artifact_events to service_role;
grant usage on sequence artifactkit.artifact_events_seq_seq to service_role;

create or replace function public.artifactkit_append_events(p_records jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $fn$
declare
  record jsonb;
  assigned bigint[] := '{}';
  cursor_seq bigint;
begin
  if jsonb_array_length(p_records) = 0 then return '[]'::jsonb; end if;
  -- A sequence alone orders reservations, not commits. Serialize the small append section
  -- before allocating any seq, so a cursor can never overtake an uncommitted lower number.
  perform pg_advisory_xact_lock(1095914565, 'artifactkit.artifact_events'::regclass::integer);
  for record in select value from jsonb_array_elements(p_records) loop
    insert into artifactkit.artifact_events(artifact_id, event, at)
    values(record->>'artifactId', record->'event', (record->>'at')::timestamptz)
    returning seq into cursor_seq;
    assigned := array_append(assigned, cursor_seq);
  end loop;
  return to_jsonb(assigned);
end $fn$;

create or replace function public.artifactkit_read_events(p_artifact_id text, p_after bigint, p_limit integer)
returns jsonb language plpgsql stable security invoker set search_path = '' as $fn$
begin
  if p_artifact_id is null then return (${eventPage('global')}); end if;
  return (${eventPage('artifact')});
end
$fn$;

create or replace function public.artifactkit_write_events(p_write text, p_args jsonb, p_events jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $fn$
declare
  result jsonb;
  records jsonb;
  previous_share text;
  current_version integer;
  artifact_id_arg text;
  new_share text;
begin
  case p_write
    when 'artifactkit_put' then
      artifact_id_arg := p_args->'p_meta'->>'id';
      if p_args ? 'p_expected_share_token' then
        select share_token, version into previous_share, current_version
          from artifactkit.artifact_meta where id = artifact_id_arg for update;
        if found and previous_share is distinct from (p_args->>'p_expected_share_token') then
          return jsonb_build_object('ok', false, 'code', 'stale', 'currentVersion', current_version);
        end if;
      end if;
      result := public.artifactkit_put(p_args->'p_meta', p_args->>'p_mode', (p_args->>'p_expect_version')::integer, p_args->'p_versions');
      if result->'ok' = 'true'::jsonb and exists (
        select 1 from jsonb_array_elements(p_events) where value->>'type' in ('artifact.shared', 'artifact.unshared', 'artifact.share.protected')
      ) then
        new_share := p_args->'p_meta'->>'share_token';
        delete from artifactkit.artifact_share where artifact_id = artifact_id_arg and token is distinct from new_share;
        if new_share is not null then
          -- Idempotent on purpose: a passphrase change emits a share-scoped event while keeping the
          -- same token, and a plain insert would collide with the row it is meant to guarantee.
          insert into artifactkit.artifact_share(token,artifact_id) values(new_share,artifact_id_arg)
          on conflict (token) do update set artifact_id = excluded.artifact_id;
        end if;
      end if;
    when 'artifactkit_put_thread' then
      perform public.artifactkit_put_thread(p_args->'p_thread');
    when 'artifactkit_doc_apply' then
      result := to_jsonb(public.artifactkit_doc_apply(p_args->>'p_artifact_id', p_args->'p_op'));
    when 'artifactkit_doc_batch' then
      result := public.artifactkit_doc_batch(p_args->>'p_artifact_id', p_args->'p_ops');
    when 'artifactkit_state' then
      if p_args->>'p_op' not in ('put','remove') then raise exception 'expected state mutation'; end if;
      result := public.artifactkit_state(p_args->>'p_op', p_args->>'p_id', p_args->>'p_scope', p_args->>'p_key',
        p_args->'p_entry', (p_args->>'p_expect_rev')::integer, coalesce((p_args->>'p_conditional')::boolean, false));
    else raise exception 'unsupported artifactkit write';
  end case;
  if result = 'false'::jsonb or result->'ok' = 'false'::jsonb then return result; end if;
  select jsonb_agg(jsonb_build_object('artifactId', value->>'id', 'event', value, 'at', statement_timestamp()) order by n)
    into records from jsonb_array_elements(p_events) with ordinality as items(value, n);
  perform public.artifactkit_append_events(coalesce(records, '[]'::jsonb));
  return result;
end $fn$;

revoke all on function public.artifactkit_append_events(jsonb) from public, anon, authenticated;
revoke all on function public.artifactkit_read_events(text,bigint,integer) from public, anon, authenticated;
revoke all on function public.artifactkit_write_events(text,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.artifactkit_append_events(jsonb) to service_role;
grant execute on function public.artifactkit_read_events(text,bigint,integer) to service_role;
grant execute on function public.artifactkit_write_events(text,jsonb,jsonb) to service_role;
`;

/** Also accepts the application cursor request, so spreading the adapter into host deps
 * supplies a working HTTP reader to hosts that previously had no events property.
 */
export type SupabaseActivity = EventLog & Pick<EventService, 'since' | 'waitFor'> & { available(): Promise<boolean> };

export function createSupabaseEventLog(rpc: RpcCall, available: () => Promise<boolean>): SupabaseActivity {
  const read = (id: string | null, after: number, limit: number) =>
    rpc<EventRecord[]>('artifactkit_read_events', { p_artifact_id: id, p_after: after, p_limit: limit });
  const log: EventLog = {
    available,
    append: (records) => rpc('artifactkit_append_events', { p_records: records }),
    since: read,
    sinceAll: (after, limit) => read(null, after, limit),
  };
  const reader = createEventService({ log, clock: { now: () => new Date() } });
  function since(request: SinceInput): ReturnType<EventService['since']>;
  function since(id: string, after: number, limit: number): ReturnType<EventLog['since']>;
  function since(input: SinceInput | string, after = 0, limit = 100) {
    return typeof input === 'string' ? read(input, after, limit) : reader.since(input);
  }
  return { ...log, available, since, waitFor: reader.waitFor };
}
