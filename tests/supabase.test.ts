/**
 * The Supabase adapter against a real Postgres (PGlite), through the same RPC surface PostgREST
 * exposes. The conformance suite covers the shared contract; this file covers what is specific here:
 * atomicity, the version guard under contention, comments, and that the migration really does lock
 * the RPCs to service_role.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSupabaseAdapter, SUPABASE_RPC_NAMES, SUPABASE_SCHEMA_SQL } from '../src/adapters/supabase/index.ts';
import { createDbService } from '../src/application/db.ts';
import { createEventService } from '../src/application/events.ts';
import { createStateService } from '../src/application/state.ts';
import { openThread } from '../src/application/comments.ts';
import { collectingEvents, nodeRuntime, systemClock } from '../src/adapters/runtime/node.ts';
import { getArtifact, publishArtifact, serveArtifact, shareArtifact, unshareArtifact, updateArtifact, deleteArtifact } from '../src/application/artifacts.ts';
import type { ArtifactStore } from '../src/ports/index.ts';
import type { ArtifactMeta } from '../src/domain/artifact/artifact.ts';
import type { ThreadId, ThreadState } from '../src/domain/comment/thread.ts';
import { supabaseDb, PAGE } from './helpers.ts';

const ready = supabaseDb();

const depsFor = async () => {
  const { client } = await ready;
  const adapter = createSupabaseAdapter(client);
  return {
    adapter,
    deps: { store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, runtime: nodeRuntime({ secret: 'test-secret-value-0123456789' }) },
  };
};

const rowCount = async (sql: string, ...values: unknown[]) => {
  const { db } = await ready;
  const result = await db.query<{ n: number }>(sql, values);
  return Number(result.rows[0]!.n);
};

test('capabilities are the strong ones, because the RPCs are single transactions', async () => {
  const { adapter } = await depsFor();
  assert.deepEqual(adapter.store.capabilities, {
    atomicConditionalWrite: true,
    consistentListings: true,
    transactionalBodies: true,
    keepsRuntimeDeclaration: true, // ADR 0007 step 5: capabilities and contract are columns now
  });
});

test('two writers racing on one version: exactly one wins, and the body is the winner’s', async () => {
  const first = await depsFor();
  const { meta } = await publishArtifact(first.deps, { title: 'Race', html: PAGE, owner: 'alex' });

  // Separate adapter instances, as separate requests would be.
  const a = await depsFor();
  const b = await depsFor();
  const edit = (word: string) => ({
    id: meta.id,
    by: 'alex',
    expectedVersion: 1,
    edits: [{ oldStr: '<h1>Hello</h1>', newStr: `<h1>${word}</h1>` }],
  });
  const settled = await Promise.allSettled([updateArtifact(a.deps, edit('Alpha')), updateArtifact(b.deps, edit('Beta'))]);

  assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 1);
  const loser = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult;
  assert.match(String((loser.reason as { code?: string }).code ?? loser.reason), /conflict|changed/i);

  const winner = settled.find((s) => s.status === 'fulfilled') as PromiseFulfilledResult<{ version: number }>;
  assert.equal(winner.value.version, 2);
  const stored = await first.adapter.store.get(meta.id);
  assert.equal(stored?.version, 2);
  assert.equal(stored?.versions.length, 2);
  const html = await first.adapter.bodies.get(`${meta.id}/2`);
  assert.match(html ?? '', /Alpha|Beta/);
  // Only one of the two edits is in the stored page.
  assert.equal(((html ?? '').match(/Alpha|Beta/g) ?? []).length, 1);
});

test('concurrent updates sharing one adapter commit exactly the winning operation body', async () => {
  const { adapter, deps } = await depsFor();
  const { meta } = await publishArtifact(deps, { title: 'Shared race', html: PAGE, owner: 'alex' });
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const rendezvous = async () => {
    if (++arrived === 8) release();
    await gate;
  };
  const atomicPut = adapter.store.putWithBodies;
  const store: ArtifactStore = {
    ...adapter.store,
    async put(...args) {
      await rendezvous();
      await adapter.store.put(...args);
    },
    ...(atomicPut ? {
      async putWithBodies(...args: Parameters<NonNullable<ArtifactStore['putWithBodies']>>) {
        await rendezvous();
        await atomicPut(...args);
      },
    } : {}),
  };
  const settled = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => updateArtifact(
    { ...deps, store },
    { id: meta.id, by: 'alex', expectedVersion: 1, title: `Writer ${i}`, html: PAGE.replace('Hello', `Writer ${i}`) },
  )));
  const winners = settled.filter((result): result is PromiseFulfilledResult<ArtifactMeta> => result.status === 'fulfilled');
  assert.equal(winners.length, 1);
  for (const result of settled) {
    if (result.status === 'rejected') assert.equal((result.reason as { code: string }).code, 'conflict');
  }
  const winner = winners[0]!.value;
  const stored = await getArtifact(deps, meta.id);
  assert.equal(stored.meta.title, winner.title);
  assert.equal(stored.html, PAGE.replace('Hello', winner.title), 'body must belong to the winning metadata');
  assert.equal((await getArtifact(deps, meta.id, 1)).html, PAGE, 'the previous version is unchanged');
});

test('core writes use operation bundles and metadata-only changes cannot flush staged bodies', async () => {
  const { adapter, deps } = await depsFor();
  const noStaging = {
    ...deps,
    bodies: { ...adapter.bodies, put: async () => { throw new Error('core must not stage bodies'); } },
  };
  const { meta } = await publishArtifact(noStaging, { title: 'Atomic', html: PAGE, owner: 'alex' });
  await updateArtifact(noStaging, {
    id: meta.id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'Committed'),
  });
  await adapter.bodies.put(`${meta.id}/2`, PAGE.replace('Hello', 'UNCOMMITTED'));
  assert.equal(await adapter.bodies.get(`${meta.id}/2`), PAGE.replace('Hello', 'Committed'));
  await shareArtifact(noStaging, { id: meta.id, by: 'alex' });
  await unshareArtifact(noStaging, { id: meta.id, by: 'alex' });
  assert.equal((await getArtifact(deps, meta.id)).html, PAGE.replace('Hello', 'Committed'));
});

test('a failing operation-owned bundle rolls back without exposing its body', async () => {
  const { adapter, deps } = await depsFor();
  const { meta } = await publishArtifact(deps, { title: 'Bundle rollback', html: PAGE, owner: 'alex' });
  const next: ArtifactMeta = {
    ...meta, title: 'Invalid body', version: 2,
    versions: [...meta.versions, { version: 2, bytes: Number.NaN, createdAt: meta.updatedAt, createdBy: 'alex' }],
  };
  await assert.rejects(adapter.store.putWithBodies!(
    next, [{ key: `${meta.id}/2`, html: '<p>never committed</p>' }], { expectVersion: 1 },
  ));
  assert.equal((await adapter.store.get(meta.id))?.version, 1);
  assert.equal(await adapter.bodies.get(`${meta.id}/2`), null);
  assert.equal((await getArtifact(deps, meta.id)).html, PAGE);
});

test('a stale write after the race is a conflict and leaves the stored version alone', async () => {
  const { deps, adapter } = await depsFor();
  const { meta } = await publishArtifact(deps, { title: 'Stale', html: PAGE, owner: 'alex' });
  await updateArtifact(deps, { id: meta.id, by: 'alex', expectedVersion: 1, edits: [{ oldStr: 'Hello', newStr: 'One' }] });
  await assert.rejects(
    updateArtifact(deps, { id: meta.id, by: 'alex', expectedVersion: 1, edits: [{ oldStr: 'Hello', newStr: 'Two' }] }),
  );
  assert.equal((await adapter.store.get(meta.id))?.version, 2);
  assert.equal(await rowCount('select count(*)::int as n from artifactkit.artifact_version where artifact_id = $1', meta.id), 2);
});

const badMeta = (meta: ArtifactMeta): ArtifactMeta => ({
  ...meta,
  // bytes is not-null in artifact_version, so the body insert fails AFTER the metadata statement ran.
  versions: meta.versions.map((v) => ({ ...v, bytes: Number.NaN })),
});

test('atomic create: a failing body write rolls the metadata row back too', async () => {
  const { adapter, deps } = await depsFor();
  const { meta } = await publishArtifact(deps, { title: 'Seed', html: PAGE, owner: 'alex' });
  const doomed: ArtifactMeta = badMeta({ ...meta, id: 'art_doomed0000000000' as ArtifactMeta['id'] });
  await adapter.bodies.put(`${doomed.id}/1`, PAGE);
  await assert.rejects(adapter.store.put(doomed, { expectVersion: null }), /artifactkit artifactkit_put failed/);
  assert.equal(await adapter.store.get(doomed.id), null, 'no metadata row without its body');
  assert.equal(await rowCount('select count(*)::int as n from artifactkit.artifact_meta where id = $1', doomed.id), 0);
});

test('atomic update: a failing body write leaves the previous version and metadata untouched', async () => {
  const { adapter, deps } = await depsFor();
  const { meta } = await publishArtifact(deps, { title: 'Keep', html: PAGE, owner: 'alex' });
  const next: ArtifactMeta = {
    ...meta,
    title: 'Changed',
    version: 2,
    versions: [...meta.versions, { version: 2, bytes: Number.NaN, createdAt: meta.updatedAt, createdBy: 'alex' }],
  };
  await adapter.bodies.put(`${meta.id}/2`, '<p>new</p>');
  await assert.rejects(adapter.store.put(next, { expectVersion: 1 }));
  const stored = await adapter.store.get(meta.id);
  assert.equal(stored?.title, 'Keep');
  assert.equal(stored?.version, 1);
  assert.equal(await adapter.bodies.get(`${meta.id}/2`), null, 'the failed body was not left behind or served');
});

test('share, serve, unshare and delete round trip, and delete clears threads and bodies', async () => {
  const { adapter, deps } = await depsFor();
  const { meta } = await publishArtifact(deps, { title: 'Life', html: PAGE, owner: 'alex' });
  const shared = await shareArtifact(deps, { id: meta.id, by: 'alex' });
  const token = shared.token;
  assert.equal(await adapter.store.resolveShare(token), meta.id);
  const served = await serveArtifact(deps, { kind: 'share', token }, { frameAncestors: [], nowSeconds: 0, viewTokenTtl: 0 });
  assert.match(String((served as { html?: string }).html ?? ''), /Hello/);

  const thread: ThreadState = {
    id: 'thr_1' as ThreadId,
    artifactId: meta.id,
    anchor: { anchorId: null, anchorText: 'Hello', version: 1 },
    status: 'open',
    comments: [{ id: 'c1', authorId: null, authorName: 'Reader', body: 'Nice', origin: null, createdAt: '2026-01-01T00:00:00.000Z' }],
    createdAt: '2026-01-01T00:00:00.000Z',
    resolvedAt: null,
  };
  await adapter.comments.putThread(thread);

  await deleteArtifact(deps, { id: meta.id, by: 'alex' });
  assert.equal(await adapter.store.get(meta.id), null);
  assert.equal(await adapter.store.resolveShare(token), null);
  assert.equal(await adapter.bodies.get(`${meta.id}/1`), null);
  assert.deepEqual(await adapter.comments.listThreads(meta.id), []);
});

test('comments: create, add a reply idempotently, resolve, list in order', async () => {
  const { adapter, deps } = await depsFor();
  const { meta } = await publishArtifact(deps, { title: 'Talk', html: PAGE, owner: 'alex' });
  const base: ThreadState = {
    id: 'thr_a' as ThreadId,
    artifactId: meta.id,
    anchor: { anchorId: 'h1', anchorText: 'Hello', version: 1 },
    status: 'open',
    comments: [{ id: 'c1', authorId: 'u1', authorName: 'Ann', body: 'First', origin: null, createdAt: '2026-01-01T00:00:00.000Z' }],
    createdAt: '2026-01-01T00:00:00.000Z',
    resolvedAt: null,
  };
  await adapter.comments.putThread(base);
  const withReply: ThreadState = {
    ...base,
    comments: [...base.comments, { id: 'c2', authorId: null, authorName: 'Bob', body: 'Reply', origin: null, createdAt: '2026-01-01T00:01:00.000Z' }],
  };
  await adapter.comments.putThread(withReply);
  await adapter.comments.putThread(withReply); // replay: no duplicate comment

  let got = await adapter.comments.getThread(base.id);
  assert.deepEqual(got?.comments.map((c) => c.id), ['c1', 'c2']);
  assert.equal(got?.comments[0]?.authorId, 'u1');
  assert.equal(got?.comments[1]?.authorId, null);

  await adapter.comments.putThread({ ...withReply, status: 'resolved', resolvedAt: '2026-01-02T00:00:00.000Z' });
  got = await adapter.comments.getThread(base.id);
  assert.equal(got?.status, 'resolved');
  assert.equal(got?.resolvedAt, '2026-01-02T00:00:00.000Z');
  assert.equal((await adapter.comments.listThreads(meta.id)).length, 1);
  assert.equal(await adapter.comments.getThread('thr_missing' as ThreadId), null);
});

test('list is scoped to the owner and honours the limit', async () => {
  const { adapter, deps } = await depsFor();
  const mine = await publishArtifact(deps, { title: 'Mine', html: PAGE, owner: 'owner-list-1' });
  await publishArtifact(deps, { title: 'Mine 2', html: PAGE, owner: 'owner-list-1' });
  await publishArtifact(deps, { title: 'Theirs', html: PAGE, owner: 'owner-list-2' });
  const all = await adapter.store.list('owner-list-1');
  assert.equal(all.length, 2);
  assert.ok(all.every((m) => m.owner === 'owner-list-1'));
  assert.equal((await adapter.store.list('owner-list-1', { limit: 1 })).length, 1);
  assert.equal((await getArtifact(deps, mine.meta.id)).meta.id, mine.meta.id);
});

test('the migration is idempotent', async () => {
  const { db } = await ready;
  await db.exec(SUPABASE_SCHEMA_SQL);
  await db.exec(SUPABASE_SCHEMA_SQL);
});

test('permissions: only service_role can call the RPCs or touch the tables; RLS is on; nothing is SECURITY DEFINER', async () => {
  const { asRole, db } = await ready;

  for (const role of ['anon', 'authenticated']) {
    const denied = await asRole(role).rpc('artifactkit_get', { p_id: 'art_x' });
    assert.match(denied.error?.message ?? '', /permission denied/i, `${role} must not execute artifactkit_get`);
    const writeDenied = await asRole(role).rpc('artifactkit_remove', { p_id: 'art_x' });
    assert.match(writeDenied.error?.message ?? '', /permission denied/i);
    for (const [fn, args] of [
      ['artifactkit_append_events', { p_records: [] }],
      ['artifactkit_read_events', { p_artifact_id: null, p_after: 0, p_limit: 10 }],
      ['artifactkit_write_events', { p_write: 'artifactkit_put_thread', p_args: {}, p_events: [] }],
    ] as const) {
      const res = await asRole(role).rpc(fn, args);
      assert.match(res.error?.message ?? '', /permission denied/i, `${role} must not execute ${fn}`);
    }
  }
  const allowed = await asRole('service_role').rpc('artifactkit_get', { p_id: 'art_none' });
  assert.equal(allowed.error, null);

  const fns = await db.query<{ proname: string; prosecdef: boolean; args: string; cfg: string[] | null }>(
    `select p.proname, p.prosecdef, pg_get_function_arguments(p.oid) as args, p.proconfig as cfg
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'artifactkit\\_%'`,
  );
  assert.deepEqual(fns.rows.map((f) => f.proname).sort(), [...SUPABASE_RPC_NAMES].sort(), 'exactly the documented RPCs exist');
  for (const fn of fns.rows) {
    assert.equal(fn.prosecdef, false, `${fn.proname} must be SECURITY INVOKER`);
    assert.ok(fn.cfg?.some((c) => c.startsWith('search_path=')), `${fn.proname} pins its search_path`);
    assert.doesNotMatch(fn.args, /\b(sql|query|statement|command)\b/i, `${fn.proname} takes no SQL text`);
  }

  const tables = await db.query<{ relname: string; relrowsecurity: boolean }>(
    `select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'artifactkit' and c.relkind = 'r'`,
  );
  assert.equal(tables.rows.length, 13, 'artifact and native stores, collaboration, analytics, upload tickets and durable activity log');
  assert.ok(tables.rows.every((t) => t.relrowsecurity), 'RLS enabled on every table');
  for (const role of ['anon', 'authenticated']) {
    const priv = await db.query<{ ok: boolean }>(`select has_table_privilege('${role}', 'artifactkit.artifact_meta', 'select') as ok`);
    assert.equal(priv.rows[0]!.ok, false, `${role} has no table privileges`);
    const usage = await db.query<{ ok: boolean }>(`select has_schema_privilege('${role}', 'artifactkit', 'usage') as ok`);
    assert.equal(usage.rows[0]!.ok, false, `${role} has no schema usage`);
  }
});

test('a missing migration is reported as such, not as a generic failure', async () => {
  const adapter = createSupabaseAdapter({
    rpc: async () => ({ data: null, error: { message: 'Could not find the function public.artifactkit_get', code: 'PGRST202' } }),
  });
  await assert.rejects(adapter.store.get('art_x' as ArtifactMeta['id']), /schema is not installed/);
});

test('the adapter needs no SDK: it imports nothing from @supabase and sends no SQL', () => {
  const source = readFileSync(new URL('../src/adapters/supabase/index.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^import .*@supabase/m);
  assert.doesNotMatch(source, /\.from\(|\.query\(/);
});

test('Supabase records domain writes once, in order, with separate telemetry and cross-instance cursor reads', async () => {
  const { client } = await ready;
  const a = createSupabaseAdapter(client);
  const b = createSupabaseAdapter(client);
  const telemetry = collectingEvents();
  const reader = createEventService({ log: b.events, clock: systemClock, downstream: telemetry });
  const runtime = nodeRuntime({ secret: 'test-secret-value-0123456789', events: reader });
  const host = { ...a, runtime };
  const { meta } = await publishArtifact(host, { owner: 'owner', title: 'Event checks', html: PAGE });
  const data = createDbService({ docs: a.docs, clock: runtime, events: reader });
  const actor = { artifactId: meta.id, principalId: 'owner', level: 'owner' as const, rules: [] };
  await data.batch(actor, [{ op: 'set', path: 'cards/one', data: { private: 'do not copy into events' } },
    { op: 'set', path: 'cards/two', data: { count: 3 } }]);
  await data.delete(actor, 'cards/one');
  await data.delete(actor, 'cards/one'); // no row, no event
  const state = createStateService({ state: a.state, clock: runtime, events: reader });
  const input = { artifactId: meta.id, scope: { kind: 'personal' as const, principal: 'owner' }, key: 'key', principal: 'owner', artifactShared: false };
  await state.write({ ...input, value: 'secret', expectRev: null });
  await assert.rejects(state.write({ ...input, value: 'loser', expectRev: null }), /changed/);
  assert.equal(await state.remove(input), true);
  assert.equal(await state.remove(input), false);
  await openThread(host, { artifactId: meta.id, anchorId: null, anchorText: null, version: 1, authorId: 'owner', authorName: 'Owner', body: 'private comment' });
  const shared = await shareArtifact(host, { id: meta.id, by: 'owner' });
  await unshareArtifact(host, { id: meta.id, by: 'owner' });
  const page = await b.events.since({ artifactId: meta.id, after: 0, limit: 100 });
  assert.deepEqual(page.events.map(r => r.event.type), [
    'artifact.published', 'artifact.data.changed', 'artifact.data.changed', 'artifact.data.changed',
    'artifact.state.changed', 'artifact.state.changed', 'comment.thread.created', 'artifact.shared', 'artifact.unshared',
  ]);
  assert.deepEqual(page.events.map(r => r.event), telemetry.seen);
  assert.doesNotMatch(JSON.stringify(page.events), /do not copy|private comment|secret/);
  assert.equal(JSON.stringify(page.events).includes(shared.token), false);
  assert.ok(page.events.every((r, i) => i === 0 || r.seq > page.events[i - 1]!.seq));
  assert.deepEqual(await b.events.since(meta.id, page.cursor, 10), []);
  assert.equal(await b.store.resolveShare(shared.token), null);
});

test('failed outbox insertion rolls back document batches, comments, state and share revocation', async () => {
  const { db, client } = await ready;
  const a = createSupabaseAdapter(client);
  const runtime = nodeRuntime({ secret: 'test-secret-value-0123456789' });
  const host = { ...a, runtime };
  const { meta } = await publishArtifact(host, { owner: 'owner', title: 'Rollback', html: PAGE });
  const shared = await shareArtifact(host, { id: meta.id, by: 'owner' });
  const initial = await a.events.sinceAll(0, 500);
  // Fail an insert after the mutation RPC has run, without invalidating preexisting rows.
  await db.exec('alter table artifactkit.artifact_events add constraint test_outbox_unavailable check (false) not valid');
  try {
    const data = createDbService({ docs: a.docs, clock: runtime });
    const actor = { artifactId: meta.id, principalId: 'owner', level: 'owner' as const, rules: [] };
    await assert.rejects(data.batch(actor, [{ op: 'set', path: 'cards/x', data: {} }, { op: 'set', path: 'cards/y', data: {} }]), /test_outbox_unavailable/);
    assert.equal(await a.docs.count(meta.id), 0);
    const state = createStateService({ state: a.state, clock: runtime });
    const input = { artifactId: meta.id, scope: { kind: 'shared' as const }, key: 'key', principal: 'owner', artifactShared: true };
    await assert.rejects(state.write({ ...input, value: 'value' }), /test_outbox_unavailable/);
    assert.equal(await state.read(input), null);
    await assert.rejects(openThread(host, { artifactId: meta.id, version: 1, anchorId: null, anchorText: null, authorId: 'owner', authorName: 'Owner', body: 'review' }), /test_outbox_unavailable/);
    assert.deepEqual(await a.comments.listThreads(meta.id), []);
    await assert.rejects(unshareArtifact(host, { id: meta.id, by: 'owner' }), /test_outbox_unavailable/);
    assert.equal((await a.store.get(meta.id))?.shareToken, shared.token);
    assert.equal(await a.store.resolveShare(shared.token), meta.id);
    assert.deepEqual(await a.events.sinceAll(0, 500), initial);
  } finally {
    await db.exec('alter table artifactkit.artifact_events drop constraint test_outbox_unavailable');
  }
});

test('two concurrent share rotations serialise: the store refuses one commit, the retry rotates again, one link stays live', async () => {
  const { client } = await ready;
  const a = createSupabaseAdapter(client);
  const base = { ...a, runtime: nodeRuntime({ secret: 'test-secret-value-0123456789' }) };
  const { meta } = await publishArtifact(base, { owner: 'owner', title: 'Rotate', html: PAGE });
  const original = await shareArtifact(base, { id: meta.id, by: 'owner' });
  const before = await a.events.since({ artifactId: meta.id, after: 0 });
  let writers = 0;
  let release!: () => void;
  const bothReady = new Promise<void>((resolve) => { release = resolve; });
  const host = { ...base, store: { ...a.store,
    async putWithBodies(...args: Parameters<NonNullable<ArtifactStore['putWithBodies']>>) {
      if (++writers === 2) release();
      await bothReady;
      return a.store.putWithBodies!(...args);
    },
  } };
  const rotate = () => shareArtifact(host, { id: meta.id, by: 'owner', rotate: true });
  const settled = await Promise.allSettled([rotate(), rotate()]);
  // The store refused one commit (the share link moved under it). That is not a conflict of intent: the loser
  // re-reads and rotates the link it now finds, as if it had run second.
  assert.deepEqual(settled.map((op) => op.status), ['fulfilled', 'fulfilled']);
  const tokens = settled.map((op) => (op as PromiseFulfilledResult<{ token: string }>).value.token);
  assert.equal(new Set(tokens).size, 2);
  const live = (await a.store.get(meta.id))?.shareToken;
  assert.ok(live && tokens.includes(live), 'the stored link is one of the two rotations');
  assert.equal(await a.store.resolveShare(live), meta.id);
  for (const stale of [original.token, ...tokens.filter((t) => t !== live)]) assert.equal(await a.store.resolveShare(stale), null);
  // One cursor record per committed rotation, none for the refused attempt.
  assert.equal((await a.events.since(meta.id, before.cursor, 20)).length, 2);
});
