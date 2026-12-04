import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { nodeRuntime } from '../src/adapters/runtime/node.ts';
import { mintViewToken, publishArtifact, shareArtifact } from '../src/application/artifacts.ts';
import { createArtifactHandler } from '../src/http/handler.ts';
import { openThread, replyToThread, setThreadStatus } from '../src/application/comments.ts';
const PAGE = '<!doctype html><html><body>Hello</body></html>';
test('audience analytics count visits once, distinguish viewers, ignore HEAD/owner/errors, and count replies', async () => {
 const a = createMemoryAdapter();
 const deps = { store:a.store, bodies:a.bodies, comments:a.comments, analytics:a.analytics, runtime:nodeRuntime({secret:'analytics-test-secret'}) };
 const {meta} = await publishArtifact(deps,{owner:'owner',title:'Analytics',html:PAGE});
 const {token} = await shareArtifact(deps,{id:meta.id,by:'owner'});
 const handler = createArtifactHandler({deps,artifactsHost:'artifacts.test',frameAncestors:[],nowSeconds:()=>0});
 const frame = async (visitId:string,viewerKey:string) => `https://artifacts.test/v/${meta.id}?t=${encodeURIComponent(await mintViewToken(deps,{id:meta.id,exp:9999999999,share:{token,accessRev:null,visitId,viewerKey}}))}`;
 const get = (url:string,method='GET') => handler(new Request(url,{method,headers:{host:'artifacts.test'}}));
 const first = await frame('visit-one','verified-one');
 assert.equal((await get(first,'HEAD')).status,200);
 assert.equal((await a.analytics.summaries([meta.id]))[meta.id]?.views,0);
 await get(first); await get(first);
 assert.equal((await a.analytics.summaries([meta.id]))[meta.id]?.views,1);
 await get(await frame('visit-two','verified-one'));
 await get(await frame('visit-three','verified-two'));
 const owner = await mintViewToken(deps,{id:meta.id,exp:9999999999});
 await get(`https://artifacts.test/v/${meta.id}?t=${owner}`);
 await get(`https://artifacts.test/v/${meta.id}?t=invalid`);
 let metrics = (await a.analytics.summaries([meta.id]))[meta.id]!;
 assert.equal(metrics.views,3);assert.equal(metrics.uniqueViewers,2);
 const thread=await openThread(deps,{artifactId:meta.id,anchorId:null,anchorText:null,version:1,authorId:'owner',authorName:'Owner',body:'First'});
 await replyToThread(deps,{threadId:thread.id,authorId:'owner',authorName:'Owner',body:'Reply'});
 await setThreadStatus(deps,{threadId:thread.id,status:'resolved'});
 metrics=(await a.analytics.summaries([meta.id]))[meta.id]!;
 assert.equal(metrics.comments,2);
});
test('anonymous raw share loads get a browser cookie; returning browsers count as one viewer', async () => {
 const a=createMemoryAdapter();const deps={store:a.store,bodies:a.bodies,comments:a.comments,analytics:a.analytics,runtime:nodeRuntime({secret:'analytics-test-secret'})};
 const {meta}=await publishArtifact(deps,{owner:'owner',title:'Raw',html:PAGE});const {token}=await shareArtifact(deps,{id:meta.id,by:'owner'});
 const handler=createArtifactHandler({deps,artifactsHost:'artifacts.test',frameAncestors:[]});const url=`https://artifacts.test/s/${token}`;
 const first=await handler(new Request(url));const cookie=first.headers.get('set-cookie')?.split(';')[0];assert.ok(cookie);
 await handler(new Request(url,{headers:{cookie}}));
 assert.equal((await a.analytics.summaries([meta.id]))[meta.id]?.views,2);
 assert.equal((await a.analytics.summaries([meta.id]))[meta.id]?.uniqueViewers,1);
 assert.match(first.headers.get('cache-control')??'',/no-store/);
});
test('Supabase analytics are durable and idempotent, count comments live, and restrict access to service_role', async () => {
 const {supabaseDb}=await import('./helpers.ts');
 const {createSupabaseAdapter}=await import('../src/adapters/supabase/index.ts');
 const {db,client,asRole}=await supabaseDb();
 try {
  const a=createSupabaseAdapter(client);const deps={store:a.store,bodies:a.bodies,comments:a.comments,runtime:nodeRuntime({secret:'analytics-test-secret'})};
  const {meta}=await publishArtifact(deps,{owner:'owner',title:'Persistent metrics',html:PAGE});
  const input={artifactId:meta.id,visitId:'visit-one',viewerKey:'opaque-one',version:1,at:new Date().toISOString()};
  await Promise.all([a.analytics.recordView(input),a.analytics.recordView(input)]);
  await a.analytics.recordView({...input,visitId:'visit-two'});
  await a.analytics.recordView({...input,visitId:'visit-three',viewerKey:'opaque-two'});
  const thread=await openThread(deps,{artifactId:meta.id,anchorId:null,anchorText:null,version:1,authorId:'owner',authorName:'Owner',body:'Comment'});
  await replyToThread(deps,{threadId:thread.id,authorId:'owner',authorName:'Owner',body:'Reply'});
  const fresh=createSupabaseAdapter(client);
  assert.deepEqual((await fresh.analytics.summaries([meta.id]))[meta.id],{views:3,uniqueViewers:2,comments:2});
  for(const role of ['anon','authenticated']) {
   assert.match((await asRole(role).rpc('artifactkit_analytics',{p_ids:[meta.id]})).error?.message??'',/permission denied/);
   assert.match((await asRole(role).rpc('artifactkit_record_view',{p_view:input})).error?.message??'',/permission denied/);
  }
  await a.store.remove(meta.id);
  assert.deepEqual(await fresh.analytics.summaries([meta.id]),{});
  assert.equal((await db.query<{n:number}>('select count(*)::int n from artifactkit.artifact_view')).rows[0]?.n,0);
 }finally{await db.close()}
});
test('analytics and the comment picker compose: the injected /v page still sets the browser cookie and counts one view', async () => {
 const a=createMemoryAdapter();const deps={store:a.store,bodies:a.bodies,comments:a.comments,analytics:a.analytics,runtime:nodeRuntime({secret:'analytics-test-secret'})};
 const {meta}=await publishArtifact(deps,{owner:'owner',title:'Composed',html:PAGE});
 const {token}=await shareArtifact(deps,{id:meta.id,by:'owner'});
 const handler=createArtifactHandler({deps,artifactsHost:'artifacts.test',frameAncestors:[],nowSeconds:()=>0,comments:true});
 const view=await mintViewToken(deps,{id:meta.id,exp:9999999999,share:{token,accessRev:null,visitId:'visit-compose',viewerKey:'viewer-compose'}});
 const response=await handler(new Request(`https://artifacts.test/v/${meta.id}?t=${encodeURIComponent(view)}`,{headers:{host:'artifacts.test'}}));
 assert.equal(response.status,200);
 assert.match(await response.text(),/artifactkit\.comments/);
 assert.equal((await a.analytics.summaries([meta.id]))[meta.id]?.views,1);
});
