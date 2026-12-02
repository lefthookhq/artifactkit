/** Additive analytics extension. No email, IP, user-agent, referrer, title or HTML is stored. */
export const SUPABASE_ANALYTICS_SCHEMA_SQL = `
create table if not exists artifactkit.artifact_view (
 artifact_id text not null references artifactkit.artifact_meta(id) on delete cascade,
 visit_id text not null check (length(visit_id) between 1 and 128),
 viewer_key text not null check (length(viewer_key) between 1 and 200),
 version integer not null check (version > 0),
 viewed_at timestamptz not null,
 primary key (artifact_id, visit_id)
);
create index if not exists artifact_view_viewer on artifactkit.artifact_view(artifact_id, viewer_key);
alter table artifactkit.artifact_view enable row level security;
revoke all on artifactkit.artifact_view from public, anon, authenticated;
grant select, insert, delete on artifactkit.artifact_view to service_role;

create or replace function public.artifactkit_record_view(p_view jsonb)
returns void language sql security invoker set search_path = '' as $fn$
 insert into artifactkit.artifact_view(artifact_id,visit_id,viewer_key,version,viewed_at)
 values(p_view->>'artifactId',p_view->>'visitId',p_view->>'viewerKey',(p_view->>'version')::integer,(p_view->>'at')::timestamptz)
 on conflict (artifact_id,visit_id) do nothing;
$fn$;

create or replace function public.artifactkit_analytics(p_ids jsonb)
returns jsonb language sql stable security invoker set search_path = '' as $fn$
 select coalesce(jsonb_object_agg(m.id,jsonb_build_object(
  'views',(select count(*) from artifactkit.artifact_view v where v.artifact_id=m.id),
  'uniqueViewers',(select count(distinct v.viewer_key) from artifactkit.artifact_view v where v.artifact_id=m.id),
  'comments',(select count(*) from artifactkit.comment c join artifactkit.comment_thread t on t.id=c.thread_id where t.artifact_id=m.id)
 )),'{}'::jsonb)
 from artifactkit.artifact_meta m
 where m.id in (select jsonb_array_elements_text(p_ids));
$fn$;
revoke all on function public.artifactkit_record_view(jsonb) from public, anon, authenticated;
revoke all on function public.artifactkit_analytics(jsonb) from public, anon, authenticated;
grant execute on function public.artifactkit_record_view(jsonb) to service_role;
grant execute on function public.artifactkit_analytics(jsonb) to service_role;
notify pgrst, 'reload schema';
`;
