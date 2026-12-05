import { test } from 'node:test';
import assert from 'node:assert/strict';
import { supabaseDb, PAGE } from './helpers.ts';
import { createSupabaseAdapter } from '../src/adapters/supabase/index.ts';
import { publishArtifact, shareArtifact, mintViewToken, serveArtifact, updateArtifact, unshareArtifact } from '../src/application/artifacts.ts';
import { setAccessSettings } from '../src/application/access.ts';
import { DEFAULT_ACCESS } from '../src/domain/access.ts';
import { nodeRuntime } from '../src/adapters/runtime/node.ts';
import { createStateService } from '../src/application/state.ts';

test('Supabase collaboration: state CAS, access CAS, lead consent, revocation and role edits', async () => {
 const { client, db, asRole } = await supabaseDb();
 try {
  const adapter = createSupabaseAdapter(client);
 const deps = { ...adapter, verifiesVisitors: true, runtime: nodeRuntime({ secret: 'collaboration-secret-for-tests' }) };
  const { meta } = await publishArtifact(deps, { owner: 'owner', title: 'Check', html: PAGE });
  const state = createStateService({ state: adapter.state, clock: deps.runtime });
  const input = { artifactId: meta.id, scope: { kind: 'personal' as const, principal: 'owner' }, key: 'count', principal: 'owner', artifactShared: false };
  const first = await state.write({ ...input, value: '1', expectRev: null });
  assert.equal(first.rev, 1);
  const race = await Promise.allSettled([state.write({ ...input, value: '2', expectRev: 1 }), state.write({ ...input, value: '3', expectRev: 1 })]);
  assert.equal(race.filter(r=>r.status==='fulfilled').length, 1);
  assert.equal((await state.read(input))?.rev, 2);
  // Last-write-wins writers each get the entry they committed, with a rev nobody else was handed.
  const lww = await Promise.all(['x', 'y', 'z', 'w'].map((value) => state.write({ ...input, key: 'lww', value })));
  assert.deepEqual(lww.map((r) => r.value), ['x', 'y', 'z', 'w']);
  assert.deepEqual(lww.map((r) => r.rev).sort(), [1, 2, 3, 4]);
  assert.equal(await adapter.state.get(meta.id, 'personal:someone-else', 'count'), null);
  const settings = { ...DEFAULT_ACCESS, linkRole: 'editor' as const };
  await setAccessSettings(deps, { id: meta.id, owner: 'owner', settings, expectRev: null });
  await assert.rejects(setAccessSettings(deps, { id: meta.id, owner: 'owner', settings, expectRev: null }), /changed/);
  await assert.rejects(setAccessSettings(deps, { id: meta.id, owner: 'intruder', settings, expectRev: 1 }), /owner/);
  const { token } = await shareArtifact(deps, { id: meta.id, by: 'owner' });
  const editor = { identity: { id: 'visitor', verifiedEmail: 'a@example.com' }, token };
  const edited = await updateArtifact(deps, { id: meta.id, by: 'visitor', expectedVersion: 1, html: PAGE.replace('Hello', 'Editor'), editor });
  assert.equal(edited.versions[1]?.createdBy, 'visitor');
  const frameToken = await mintViewToken(deps, { id: meta.id, exp: 9999999999, share: { token, accessRev: 1 } });
  const serve = () => serveArtifact(deps, { kind: 'view', id: meta.id, token: frameToken }, { frameAncestors: [], nowSeconds: 0, viewTokenTtl: 0 });
  assert.match((await serve()).html, /Editor/);
  await setAccessSettings(deps, { id: meta.id, owner: 'owner', settings: DEFAULT_ACCESS, expectRev: 1 });
  await assert.rejects(serve(), /permissions changed/);
  await assert.rejects(updateArtifact(deps, { id: meta.id, by: 'visitor', expectedVersion: 2, html: PAGE, editor }), /owner/);
  await unshareArtifact(deps, { id: meta.id, by: 'owner' });
  await assert.rejects(serve(), /permissions changed/);
  await adapter.leads.record({ artifactId: meta.id, email: 'Friend@Example.com', version: 2, capturedAt: new Date().toISOString(), verifiedAt: new Date().toISOString(), consent: 'Follow up' });
  assert.equal(await adapter.leads.record({ artifactId: meta.id, email: 'friend@example.com', version: 2, capturedAt: new Date().toISOString() }), false);
  assert.equal((await adapter.leads.list(meta.id))[0]?.consent, 'Follow up');
  assert.equal(await adapter.leads.count(meta.id), 1);
  for (const role of ['anon', 'authenticated']) for (const fn of ['artifactkit_state','artifactkit_access','artifactkit_leads']) {
   const args = fn === 'artifactkit_access' ? { p_id: meta.id } : { p_op: fn === 'artifactkit_state' ? 'usage' : 'count', p_id: meta.id };
   assert.match((await asRole(role).rpc(fn, args)).error?.message ?? '', /permission denied/);
  }
 } finally { await db.close(); }
});
