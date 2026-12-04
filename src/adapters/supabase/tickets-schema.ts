/**
 * Additive, idempotent migration for the shared upload-ticket ledger (ADR 0007 section 8).
 * Run it after the collaboration and analytics migrations, or on its own: it references no other table.
 *
 * `take` is one `DELETE ... RETURNING` inside the function, so a ticket is redeemable once even when two
 * requests race. `put` sweeps a bounded batch of expired rows, so there is no cron to run.
 */
export const SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL = `
create table if not exists artifactkit.artifact_upload_ticket (
 id text primary key,
 scope text not null,
 operation text not null check (operation in ('publish','update')),
 owner text not null,
 expires_at bigint not null,
 max_bytes integer not null,
 params jsonb not null default '{}'::jsonb
);
create index if not exists artifact_upload_ticket_expires on artifactkit.artifact_upload_ticket (expires_at);
alter table artifactkit.artifact_upload_ticket enable row level security;
revoke all on artifactkit.artifact_upload_ticket from public, anon, authenticated;
grant select, insert, update, delete on artifactkit.artifact_upload_ticket to service_role;

create or replace function public.artifactkit_upload_ticket(p_op text, p_id text default '', p_record jsonb default null, p_now bigint default 0)
returns jsonb language plpgsql security invoker set search_path = '' as $fn$
declare v_row artifactkit.artifact_upload_ticket; v_live bigint;
begin
 if p_op = 'put' then
  -- One put at a time: the count and the insert must be a single admission, or two racing mints both pass the guard.
  perform pg_advisory_xact_lock(hashtextextended('artifactkit_upload_ticket', 0));
  delete from artifactkit.artifact_upload_ticket where id in (select id from artifactkit.artifact_upload_ticket where expires_at < p_now limit 500);
  select count(*) into v_live from artifactkit.artifact_upload_ticket where expires_at >= p_now;
  if v_live >= 10000 then return jsonb_build_object('quota', true); end if;
  insert into artifactkit.artifact_upload_ticket(id,scope,operation,owner,expires_at,max_bytes,params)
  values (p_record->>'id', p_record->>'scope', p_record->>'operation', p_record->>'owner', (p_record->>'expiresAt')::bigint, (p_record->>'maxBytes')::integer, coalesce(p_record->'params','{}'::jsonb))
  on conflict (id) do update set scope=excluded.scope, operation=excluded.operation, owner=excluded.owner, expires_at=excluded.expires_at, max_bytes=excluded.max_bytes, params=excluded.params;
  return jsonb_build_object('ok', true);
 elsif p_op = 'take' then
  delete from artifactkit.artifact_upload_ticket where id = p_id returning * into v_row;
  if not found or v_row.expires_at < p_now then return null; end if;
  return jsonb_build_object('id',v_row.id,'scope',v_row.scope,'operation',v_row.operation,'owner',v_row.owner,'expiresAt',v_row.expires_at,'maxBytes',v_row.max_bytes,'params',v_row.params);
 end if;
 raise exception 'Unknown upload ticket operation';
end $fn$;
revoke all on function public.artifactkit_upload_ticket(text,text,jsonb,bigint) from public,anon,authenticated;
grant execute on function public.artifactkit_upload_ticket(text,text,jsonb,bigint) to service_role;
notify pgrst, 'reload schema';
`;
