import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPosthogAudienceAnalytics } from '../src/adapters/posthog/index.ts';
import { asArtifactId } from '../src/domain/artifact/artifact.ts';
const id = asArtifactId('art_1234567890abcdef');
const other = asArtifactId('art_abcdef1234567890');
const input = { artifactId:id, visitId:'visit-1', viewerKey:'opaque-viewer', version:1, at:'2026-12-02T00:00:00.000Z' };
test('PostHog capture is awaited, stable across renewals and limited to an explicit property allowlist', async () => {
 const calls: { url:string; init:RequestInit }[]=[];
 const adapter=createPosthogAudienceAnalytics({projectToken:'project-token',installation:'site',fetchImpl:async (url,init)=>{calls.push({url:String(url),init:init!});return new Response('1')}});
 await adapter.recordView({...input, title:'private title'} as typeof input);
 await adapter.recordView({...input, at:'2026-12-02T00:00:01.000Z'});
 const first=JSON.parse(String(calls[0]!.init.body)), second=JSON.parse(String(calls[1]!.init.body));
 assert.equal(first.uuid,second.uuid);assert.equal(first.distinct_id,'opaque-viewer');assert.equal(first.event,'artifact_audience_viewed');
 assert.equal(first.properties.title,undefined);assert.equal(first.properties.$process_person_profile,false);
 assert.deepEqual(Object.keys(first.properties).sort(),['artifact_id','visit_id','version','installation','channel','$lib','$process_person_profile','$geoip_disable'].sort());
 assert.ok(calls[0]!.init.signal);assert.equal(calls[0]!.init.redirect,'error');
});
test('PostHog summaries use a saved endpoint, cache only audience data, and zero-fill missing rows', async () => {
 let now=0, count=0;
 const adapter=createPosthogAudienceAnalytics({projectToken:'token',installation:'site',projectId:'42',personalApiKey:'secret',now:()=>now,fetchImpl:async(url,init)=>{
  count++;assert.match(String(url),/\/endpoints\/artifactkit-audience\/run\/$/);
  assert.equal((init!.headers as Record<string,string>).Authorization,'Bearer secret');
  assert.equal(JSON.parse(String(init!.body)).query,undefined);
  return Response.json({columns:['unique_viewers','artifact_id','views'],results:[[2,id,3]]});
 }});
 assert.deepEqual(await adapter.summaries([id,other]),{[id]:{views:3,uniqueViewers:2},[other]:{views:0,uniqueViewers:0}});
 await adapter.summaries([id]);assert.equal(count,1);now=60_001;await adapter.summaries([id]);assert.equal(count,2);
});
test('PostHog failures and incomplete responses are never cached as zero counts', async () => {
 let response:Response=Response.json({hasMore:true,columns:[],results:[]});let calls=0;
 const adapter=createPosthogAudienceAnalytics({projectToken:'token',installation:'site',projectId:'42',personalApiKey:'secret',fetchImpl:async()=>{calls++;return response.clone()}});
 await assert.rejects(adapter.summaries([id]),/Incomplete/);
 response=Response.json({columns:['artifact_id','views','unique_viewers'],results:[[id,-1,0]]});
 await assert.rejects(adapter.summaries([id]),/Invalid/);
 response=new Response('failed',{status:503});await assert.rejects(adapter.summaries([id]),/503/);
 assert.equal(calls,3);await assert.rejects(adapter.recordView(input),/503/);
});
test('PostHog adapter refuses unsafe IDs/hosts and allows capture without query credentials', async () => {
 assert.throws(()=>createPosthogAudienceAnalytics({projectToken:'t',installation:'s',apiHost:'http://example.test'}));
 const adapter=createPosthogAudienceAnalytics({projectToken:'t',installation:'s'});
 await assert.rejects(adapter.summaries(["bad,id" as typeof id]));
 await assert.rejects(adapter.summaries([id]),/credentials/);
 assert.deepEqual(await adapter.summaries([]),{});
});
test('PostHog summaries answer a request even when inserting its new ids evicts one of its cached ids', async () => {
 const ids = Array.from({ length: 1000 }, (_, i) => asArtifactId(`art_${i.toString(36).padStart(16, '0')}`));
 const fresh = asArtifactId('art_zzzzzzzzzzzzzzzz');
 let calls = 0;
 const adapter = createPosthogAudienceAnalytics({ projectToken: 'token', installation: 'site', projectId: '42', personalApiKey: 'secret', fetchImpl: async (_url, init) => {
  calls++;
  const asked = String(JSON.parse(String(init!.body)).variables.artifact_ids).split(',');
  return Response.json({ columns: ['artifact_id', 'views', 'unique_viewers'], results: asked.includes(fresh) ? [[fresh, 5, 4]] : [] });
 } });
 await adapter.summaries(ids); // the cache is now full; ids[0] is its oldest entry
 const out = await adapter.summaries([ids[0]!, fresh]);
 assert.equal(calls, 2);
 assert.deepEqual(out, { [ids[0]!]: { views: 0, uniqueViewers: 0 }, [fresh]: { views: 5, uniqueViewers: 4 } });
});
