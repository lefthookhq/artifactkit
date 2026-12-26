/** Additive, idempotent migration for deployments adopting persistent state and access settings. */
export const SUPABASE_COLLABORATION_SCHEMA_SQL = `
create table if not exists artifactkit.artifact_state (
 artifact_id text not null references artifactkit.artifact_meta(id) on delete cascade,
 scope text not null, key text not null, value text not null, rev integer not null,
 bytes integer not null, updated_at timestamptz not null,
 primary key (artifact_id, scope, key)
);
create table if not exists artifactkit.artifact_access (
 artifact_id text primary key references artifactkit.artifact_meta(id) on delete cascade,
 settings jsonb not null, rev integer not null default 1
);
create table if not exists artifactkit.artifact_lead (
 artifact_id text not null references artifactkit.artifact_meta(id) on delete cascade,
 email text not null, captured_at timestamptz not null default now(),
 version integer not null, verified_at timestamptz, consent text, primary key (artifact_id,email)
);
alter table artifactkit.artifact_state enable row level security;
alter table artifactkit.artifact_access enable row level security;
alter table artifactkit.artifact_lead enable row level security;
revoke all on artifactkit.artifact_state, artifactkit.artifact_access, artifactkit.artifact_lead from public, anon, authenticated;
grant select, insert, update, delete on artifactkit.artifact_state, artifactkit.artifact_access, artifactkit.artifact_lead to service_role;

create or replace function public.artifactkit_state(p_op text, p_id text, p_scope text default '', p_key text default '', p_entry jsonb default null, p_expect_rev integer default null, p_conditional boolean default false)
returns jsonb language plpgsql security invoker set search_path = '' as $fn$
declare v_current integer; v_rows integer; v_bytes integer; v_total bigint; v_count integer; v_result jsonb;
begin
 if p_op = 'get' then
  return (select jsonb_build_object('artifactId',artifact_id,'scope',scope,'key',key,'value',value,'rev',rev,'bytes',bytes,'updatedAt',updated_at) from artifactkit.artifact_state where artifact_id=p_id and scope=p_scope and key=p_key);
 elsif p_op = 'list' then
  return (select coalesce(jsonb_agg(jsonb_build_object('key',key,'rev',rev,'bytes',bytes,'updatedAt',updated_at) order by key),'[]'::jsonb) from artifactkit.artifact_state where artifact_id=p_id and scope=p_scope and left(key,length(p_key))=p_key);
 elsif p_op = 'usage' then
  return (select to_jsonb(coalesce(sum(bytes),0)) from artifactkit.artifact_state where artifact_id=p_id);
 elsif p_op = 'removeArtifact' then
  delete from artifactkit.artifact_state where artifact_id=p_id;
  get diagnostics v_rows = row_count; return to_jsonb(v_rows);
 elsif p_op = 'remove' then
  delete from artifactkit.artifact_state where artifact_id=p_id and scope=p_scope and key=p_key;
  get diagnostics v_rows = row_count; return to_jsonb(v_rows>0);
 elsif p_op <> 'put' then raise exception 'Unknown state operation'; end if;
 -- Serialize quota checks and all writes for one artifact, including writers on different keys.
 perform 1 from artifactkit.artifact_meta where id=p_id for update;
 if not found then raise exception 'No such artifact'; end if;
 select rev into v_current from artifactkit.artifact_state where artifact_id=p_id and scope=p_scope and key=p_key;
 if p_conditional and v_current is distinct from p_expect_rev then return 'false'::jsonb; end if;
 v_bytes := octet_length(p_entry->>'value');
 if v_bytes > 262144 or length(p_key)>256 or p_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$' then raise exception 'State key or value exceeds limits'; end if;
 select coalesce(sum(bytes),0) into v_total from artifactkit.artifact_state where artifact_id=p_id and not(scope=p_scope and key=p_key);
 select count(*) into v_count from artifactkit.artifact_state where artifact_id=p_id and scope=p_scope;
 if v_total+v_bytes > 20971520 or (v_current is null and v_count>=1000) then raise exception 'Artifact state quota exceeded'; end if;
 insert into artifactkit.artifact_state values(p_id,p_scope,p_key,p_entry->>'value',coalesce(v_current,0)+1,v_bytes,(p_entry->>'updatedAt')::timestamptz)
 on conflict(artifact_id,scope,key) do update set value=excluded.value,rev=excluded.rev,bytes=excluded.bytes,updated_at=excluded.updated_at
 returning jsonb_build_object('artifactId',artifact_id,'scope',scope,'key',key,'value',value,'rev',rev,'bytes',bytes,'updatedAt',updated_at) into v_result;
 return v_result;
end $fn$;

create or replace function public.artifactkit_access(p_id text, p_settings jsonb default null, p_expect_rev integer default null)
returns jsonb language plpgsql security invoker set search_path = '' as $fn$
declare v_rows integer;
begin
 if p_settings is null then return (select jsonb_build_object('settings',settings,'rev',rev) from artifactkit.artifact_access where artifact_id=p_id); end if;
 if p_expect_rev is null then
  insert into artifactkit.artifact_access values(p_id,p_settings,1) on conflict do nothing;
 else
  update artifactkit.artifact_access set settings=p_settings,rev=rev+1 where artifact_id=p_id and rev=p_expect_rev;
 end if;
 get diagnostics v_rows = row_count; return to_jsonb(v_rows>0);
end $fn$;

create or replace function public.artifactkit_access_remove_person(p_email text)
returns integer language plpgsql security invoker set search_path = '' as $fn$
declare v_rows integer;
begin
 -- One update: a row changed concurrently is re-read before it is rewritten, and rev moves so a stale save fails.
 update artifactkit.artifact_access a set
  settings = jsonb_set(a.settings, '{grants}', coalesce((select jsonb_agg(g.value order by g.ordinality) from jsonb_array_elements(a.settings->'grants') with ordinality as g where lower(g.value->>'email') is distinct from lower(p_email)), '[]'::jsonb)),
  rev = a.rev+1
 where exists (select 1 from jsonb_array_elements(a.settings->'grants') as g where lower(g.value->>'email') = lower(p_email));
 get diagnostics v_rows = row_count; return v_rows;
end $fn$;

create or replace function public.artifactkit_leads(p_op text, p_id text default '', p_lead jsonb default null, p_before timestamptz default null)
returns jsonb language plpgsql security invoker set search_path = '' as $fn$
declare v_rows integer;
begin
 if p_op='record' then
  insert into artifactkit.artifact_lead(artifact_id,email,captured_at,version,verified_at,consent) values(p_id,lower(p_lead->>'email'),(p_lead->>'capturedAt')::timestamptz,(p_lead->>'version')::integer,(p_lead->>'verifiedAt')::timestamptz,p_lead->>'consent') on conflict do nothing;
  get diagnostics v_rows = row_count; return to_jsonb(v_rows>0);
 elsif p_op='list' then
  return (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('artifactId',artifact_id,'email',email,'version',version,'capturedAt',captured_at,'verifiedAt',verified_at,'consent',consent)) order by captured_at),'[]'::jsonb) from artifactkit.artifact_lead where artifact_id=p_id);
 elsif p_op='removePerson' and p_lead->>'email' is not null then
  delete from artifactkit.artifact_lead where lower(email)=lower(p_lead->>'email');
  get diagnostics v_rows = row_count; return to_jsonb(v_rows);
 elsif p_op='count' then return (select to_jsonb(count(*)) from artifactkit.artifact_lead where artifact_id=p_id);
 elsif p_op='prune' and p_before is not null then
  delete from artifactkit.artifact_lead where captured_at<p_before;
  get diagnostics v_rows = row_count; return to_jsonb(v_rows);
 end if;
 raise exception 'Unknown lead operation';
end $fn$;
revoke all on function public.artifactkit_state(text,text,text,text,jsonb,integer,boolean) from public,anon,authenticated;
revoke all on function public.artifactkit_access(text,jsonb,integer) from public,anon,authenticated;
revoke all on function public.artifactkit_leads(text,text,jsonb,timestamptz) from public,anon,authenticated;
revoke all on function public.artifactkit_access_remove_person(text) from public,anon,authenticated;
grant execute on function public.artifactkit_access_remove_person(text) to service_role;
grant execute on function public.artifactkit_state(text,text,text,text,jsonb,integer,boolean) to service_role;
grant execute on function public.artifactkit_access(text,jsonb,integer) to service_role;
grant execute on function public.artifactkit_leads(text,text,jsonb,timestamptz) to service_role;
notify pgrst, 'reload schema';
`;
