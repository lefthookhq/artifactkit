/**
 * Delete completeness: removing an artifact leaves no orphan data in any store the adapter provides.
 *
 * Every adapter that can run here (memory, fs, Cloudflare KV, PGlite-backed Postgres, PGlite-backed
 * Supabase) is seeded with one artifact's worth of everything it implements -- versions, a comment
 * thread, access settings, an invite with a recorded view, an analytics view, a lead, state, a
 * proposal-style body that is not a version body -- next to an unrelated artifact that must survive.
 * After `deleteArtifact` nothing of the first may remain, a second sweep is a no-op, and the second
 * artifact is untouched.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteArtifact, getArtifact, publishArtifact, purgeArtifactRemnants, updateArtifact, type Deps } from '../src/application/artifacts.ts';
import { createMemoryAdapter, createMemoryAccessRequestStore, createMemoryVerificationCodeStore } from '../src/adapters/memory/index.ts';
import { createFsAdapter } from '../src/adapters/fs/index.ts';
import { createKvAdapter } from '../src/adapters/cloudflare/kv.ts';
import { createPostgresAdapter, EMBED_GRANT_SCHEMA_SQL, embedGrantSchemaSql, pgNames } from '../src/adapters/postgres/index.ts';
import { createSupabaseAdapter } from '../src/adapters/supabase/index.ts';
import { nodeRuntime } from '../src/adapters/runtime/node.ts';
import type { ThreadId, ThreadState } from '../src/domain/comment/thread.ts';
import type { StateEntry } from '../src/domain/state/state.ts';
import { DEFAULT_ACCESS } from '../src/domain/access.ts';
import type { ArtifactRemovalHook } from '../src/ports/index.ts';
import { TEST_SCHEMA, fakeKv, freshPglite, freshSupabaseDb, PAGE } from './helpers.ts';

const runtime = () => nodeRuntime({ secret: 'test-secret-value-0123456789' });
const AT = '2026-01-01T00:00:00.000Z';

const threadOf = (artifactId: string, id: string): ThreadState => ({
  id: id as ThreadId,
  artifactId,
  anchor: { anchorId: null, anchorText: 'Hello', version: 1 },
  status: 'open',
  comments: [
    { id: `${id}_c1`, authorId: null, authorName: 'Reader', body: 'Nice', origin: null, createdAt: AT },
    { id: `${id}_c2`, authorId: null, authorName: 'Owner', body: 'Thanks', origin: null, createdAt: AT },
  ],
  createdAt: AT,
  resolvedAt: null,
});

const entryOf = (artifactId: string, scope: string, key: string): StateEntry => ({ artifactId, scope, key, value: 'v', rev: 1, bytes: 1, updatedAt: AT });

interface Env {
  readonly deps: Deps;
  /** Extra assertions that read the backing storage directly, for what no port can list. */
  readonly rows?: (artifactId: string) => Promise<Record<string, number>>;
  /** The adapter stores any body key, not only `<id>/<version>`. */
  readonly blobBodies: boolean;
}

type Make = () => Promise<Env>;

const makeMemory: Make = async () => {
  const a = createMemoryAdapter();
  return {
    blobBodies: true,
    deps: {
      store: a.store, bodies: a.bodies, comments: a.comments, state: a.state, access: a.access, analytics: a.analytics,
      leads: a.leads, invites: a.invites, embedGrants: a.embeds, codes: createMemoryVerificationCodeStore(),
      requests: createMemoryAccessRequestStore(), caps: { grants: a.grants, docs: a.docs, assets: a.assets }, runtime: runtime(),
    },
  };
};

const makeFs: Make = async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifactkit-delete-'));
  const a = createFsAdapter(root);
  return {
    blobBodies: true,
    deps: {
      store: a.store, bodies: a.bodies, comments: a.comments, state: a.state, leads: a.leads, embedGrants: a.embeds,
      caps: { grants: a.grants, docs: a.docs, assets: a.assets }, runtime: runtime(),
    },
  };
};

const makeKv: Make = async () => {
  const a = createKvAdapter(fakeKv());
  return { blobBodies: true, deps: { store: a.store, bodies: a.bodies, comments: a.comments, state: a.state, runtime: runtime() } };
};

const makePostgres = (schema?: string): Make => async () => {
  const { pool, db } = await freshPglite(schema);
  const t = (name: string) => (schema === undefined ? name : `"${schema}".${name}`);
  // opt-in schema, not part of adapter.schema
  await db.exec(schema === undefined ? EMBED_GRANT_SCHEMA_SQL : embedGrantSchemaSql(pgNames({ schema })));
  await pool.query(`truncate ${['artifact_state', 'artifact_blob', 'artifact_invite', 'artifact_view'].map(t).join(', ')} cascade`);
  const a = createPostgresAdapter(pool, schema === undefined ? {} : { schema });
  const count = async (sql: string, id: string) => Number(((await pool.query(sql, [id])).rows[0] as { n: number | string }).n);
  return {
    blobBodies: true,
    deps: {
      store: a.store, bodies: a.bodies, comments: a.comments, state: a.state, invites: a.invites, embedGrants: a.embeds,
      caps: { grants: a.grants, docs: a.docs }, runtime: runtime(),
    },
    rows: async (id) => ({
      artifact_meta: await count(`select count(*) n from ${t('artifact_meta')} where id = $1`, id),
      artifact_version: await count(`select count(*) n from ${t('artifact_version')} where artifact_id = $1`, id),
      artifact_blob: await count(`select count(*) n from ${t('artifact_blob')} where artifact_id = $1`, id),
      comment_thread: await count(`select count(*) n from ${t('comment_thread')} where artifact_id = $1`, id),
      comment: await count(`select count(*) n from ${t('comment')} where thread_id in (select id from ${t('comment_thread')} where artifact_id = $1)`, id),
      artifact_state: await count(`select count(*) n from ${t('artifact_state')} where artifact_id = $1`, id),
      artifact_invite: await count(`select count(*) n from ${t('artifact_invite')} where artifact_id = $1`, id),
      artifact_view: await count(`select count(*) n from ${t('artifact_view')} where artifact_id = $1`, id),
    }),
  };
};

const makeSupabase: Make = async () => {
  const { client, db } = await freshSupabaseDb();
  await db.exec('truncate artifactkit.artifact_state, artifactkit.artifact_access, artifactkit.artifact_lead, artifactkit.artifact_view cascade');
  const a = createSupabaseAdapter(client);
  const count = async (sql: string, id: string) => Number(((await db.query<{ n: number | string }>(sql, [id])).rows[0])!.n);
  return {
    blobBodies: false,
    deps: {
      store: a.store, bodies: a.bodies, comments: a.comments, state: a.state, access: a.access, analytics: a.analytics,
      leads: a.leads, caps: { grants: a.grants, docs: a.docs }, runtime: runtime(),
    },
    rows: async (id) => ({
      artifact_meta: await count('select count(*) n from artifactkit.artifact_meta where id = $1', id),
      artifact_version: await count('select count(*) n from artifactkit.artifact_version where artifact_id = $1', id),
      comment_thread: await count('select count(*) n from artifactkit.comment_thread where artifact_id = $1', id),
      comment: await count('select count(*) n from artifactkit.comment where thread_id in (select id from artifactkit.comment_thread where artifact_id = $1)', id),
      artifact_state: await count('select count(*) n from artifactkit.artifact_state where artifact_id = $1', id),
      artifact_access: await count('select count(*) n from artifactkit.artifact_access where artifact_id = $1', id),
      artifact_lead: await count('select count(*) n from artifactkit.artifact_lead where artifact_id = $1', id),
      artifact_view: await count('select count(*) n from artifactkit.artifact_view where artifact_id = $1', id),
    }),
  };
};

const adapters: [string, Make][] = [
  ['memory', makeMemory],
  ['fs', makeFs],
  ['cloudflare-kv', makeKv],
  ['postgres (pglite)', makePostgres()],
  ['postgres (pglite, own schema)', makePostgres(TEST_SCHEMA)],
  ['supabase (pglite)', makeSupabase],
];

const codes = new Map<string, string>();

/** Everything the deployment's ports can hold for one artifact. */
async function seed(env: Env, id: string, threadId: string): Promise<void> {
  const { deps } = env;
  await deps.comments.putThread(threadOf(id, threadId));
  if (deps.state) {
    await deps.state.put(entryOf(id, 'shared', 'notes'));
    await deps.state.put(entryOf(id, 'personal:p1', 'draft'));
  }
  if (deps.access) assert.equal(await deps.access.put(id as never, { ...DEFAULT_ACCESS, captureLeads: true }, null), true);
  if (deps.analytics) await deps.analytics.recordView({ artifactId: id as never, visitId: 'visit-1', viewerKey: 'viewer-1', version: 1, at: AT });
  if (deps.leads) await deps.leads.record({ artifactId: id as never, email: 'lead@example.com', version: 1, capturedAt: AT });
  if (deps.invites) {
    await deps.invites.record({ artifactId: id, email: 'jay@example.com', role: 'commenter', tokenHash: `hash_${id}`, expiresAt: null });
    await deps.invites.recordView({ artifactId: id, tokenHash: `hash_${id}`, source: 'link', version: 1 });
    await deps.invites.recordView({ artifactId: id, tokenHash: null, source: 'link', version: 1 });
  }
  if (deps.codes) codes.set(id, (await deps.codes.issue({ artifactId: id, email: 'jay@example.com', ttlSeconds: 600 })).code);
  if (deps.requests) await deps.requests.put({ artifactId: id, email: 'ask@example.com', status: 'pending', requestedAt: AT });
  if (env.blobBodies) await deps.bodies.put(`${id}/proposal-draft`, '<p>proposal</p>');
}

/** What the artifact's read paths still answer. Empty means nothing is reachable. */
async function remaining(env: Env, id: string, threadId: string): Promise<string[]> {
  const { deps } = env;
  const left: string[] = [];
  if (await deps.store.get(id as never)) left.push('meta');
  for (const v of [1, 2]) if (await deps.bodies.get(`${id}/${v}`)) left.push(`body ${v}`);
  if (env.blobBodies && (await deps.bodies.get(`${id}/proposal-draft`))) left.push('proposal body');
  if ((await deps.comments.listThreads(id)).length) left.push('threads');
  if (await deps.comments.getThread(threadId as ThreadId)) left.push('thread by id');
  if (deps.state) {
    if ((await deps.state.list(id as never, 'shared', '')).length) left.push('shared state');
    if ((await deps.state.list(id as never, 'personal:p1', '')).length) left.push('personal state');
    if ((await deps.state.usage(id as never)) !== 0) left.push('state usage');
  }
  if (deps.access && (await deps.access.get(id as never))) left.push('access');
  if (deps.leads && (await deps.leads.count(id as never)) !== 0) left.push('leads');
  if (deps.invites && (await deps.invites.list(id)).length) left.push('invites');
  if (deps.invites && (await deps.invites.byTokenHash(`hash_${id}`))) left.push('invite by token');
  if (deps.requests && (await deps.requests.list(id)).length) left.push('access requests');
  return left;
}

for (const [name, make] of adapters) {
  test(`[${name}] deleting an artifact leaves no orphan data, a second sweep is a no-op, and a neighbour is untouched`, async () => {
    const env = await make();
    const { deps } = env;
    const a = await publishArtifact(deps, { title: 'A', html: PAGE, owner: 'alex' });
    await updateArtifact(deps, { id: a.meta.id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'Two') });
    const b = await publishArtifact(deps, { title: 'B', html: PAGE, owner: 'alex' });
    await seed(env, a.meta.id, 'thr_a');
    await seed(env, b.meta.id, 'thr_b');
    assert.ok((await remaining(env, a.meta.id, 'thr_a')).length >= 5, 'the seed must put real data behind every port');

    const before = env.rows ? await env.rows(a.meta.id) : undefined;
    if (before) assert.ok(Object.values(before).every((n) => n > 0), `every table is seeded: ${JSON.stringify(before)}`);

    const result = await deleteArtifact(deps, { id: a.meta.id, by: 'alex' });
    assert.equal(result.partial, undefined, `no sweep failed: ${JSON.stringify(result.partial)}`);
    assert.ok(result.bodiesDeleted >= 2);

    assert.deepEqual(await remaining(env, a.meta.id, 'thr_a'), []);
    if (env.rows) for (const [table, n] of Object.entries(await env.rows(a.meta.id))) assert.equal(n, 0, `${table} is empty`);
    if (deps.codes) {
      assert.equal(await deps.codes.consume({ artifactId: a.meta.id, email: 'jay@example.com', code: codes.get(a.meta.id)! }), false, 'the outstanding code died with the artifact');
      assert.equal(await deps.codes.consume({ artifactId: b.meta.id, email: 'jay@example.com', code: codes.get(b.meta.id)! }), true, 'the other artifact\'s code still works');
    }

    // Idempotent: the second delete is refused as not found, and a re-run of the sweeps removes nothing.
    await assert.rejects(() => deleteArtifact(deps, { id: a.meta.id, by: 'alex' }), (error: any) => error.code === 'not_found');
    const again = await purgeArtifactRemnants(deps, { id: a.meta.id });
    assert.deepEqual(again, { bodiesDeleted: 0 });
    for (const port of [deps.comments, deps.access, deps.leads, deps.invites, deps.analytics, deps.codes, deps.requests, deps.state] as const) {
      const sweep = (port as { removeArtifact?: (id: never) => Promise<number> } | undefined)?.removeArtifact;
      if (sweep) assert.equal(await sweep.call(port, a.meta.id as never), 0);
    }

    // The neighbour kept everything.
    assert.equal((await getArtifact(deps, b.meta.id)).meta.title, 'B');
    assert.ok((await remaining(env, b.meta.id, 'thr_b')).length >= 5, 'the other artifact keeps its data');
    if (env.rows) assert.ok(Object.values(await env.rows(b.meta.id)).every((n) => n > 0));
  });

  test(`[${name}] a failing sweep is reported as partial, never resurrects the artifact, and can be re-run`, async () => {
    const env = await make();
    const seen: string[] = [];
    let broken = true;
    const hooks: ArtifactRemovalHook[] = [
      { name: 'search-index', removeArtifact: async (id) => { seen.push(id); if (broken) throw new Error('index unreachable'); return 3; } },
      { name: 'host-tables', removeArtifact: async (id) => { seen.push(`${id}:after`); } },
    ];
    const deps: Deps = { ...env.deps, removalHooks: hooks };
    const { meta } = await publishArtifact(deps, { title: 'A', html: PAGE, owner: 'alex' });
    await seed(env, meta.id, 'thr_p');

    const result = await deleteArtifact(deps, { id: meta.id, by: 'alex' });
    assert.deepEqual(result.partial, [{ sweep: 'search-index', message: 'index unreachable' }]);
    assert.deepEqual(seen, [meta.id, `${meta.id}:after`], 'a failing hook does not stop the next one');
    assert.deepEqual(await remaining(env, meta.id, 'thr_p'), [], 'the built-in sweeps ran in spite of the failure');
    await assert.rejects(() => getArtifact(deps, meta.id), (error: any) => error.code === 'not_found');

    broken = false;
    assert.deepEqual(await purgeArtifactRemnants(deps, { id: meta.id }), { bodiesDeleted: 0 });
    assert.equal(seen.length, 4, 'the retry reached the hooks again');
  });

  test(`[${name}] purgeArtifactRemnants refuses a live artifact`, async () => {
    const { deps } = await make();
    const { meta } = await publishArtifact(deps, { title: 'Live', html: PAGE, owner: 'alex' });
    await deps.comments.putThread(threadOf(meta.id, 'thr_live'));
    await assert.rejects(() => purgeArtifactRemnants(deps, { id: meta.id }), (error: any) => error.code === 'conflict');
    assert.equal((await deps.comments.listThreads(meta.id)).length, 1);
  });
}

for (const schema of [undefined, TEST_SCHEMA]) test(`postgres${schema ? ' (own schema)' : ''}: store.remove alone also removes the artifact\'s comment threads and comments`, async () => {
  const { pool } = await freshPglite(schema);
  const a = createPostgresAdapter(pool, schema === undefined ? {} : { schema });
  const deps: Deps = { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() };
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  await a.comments.putThread(threadOf(meta.id, 'thr_direct'));
  await a.store.remove(meta.id);
  assert.deepEqual(await a.comments.listThreads(meta.id), []);
  assert.equal(Number(((await pool.query(`select count(*) n from ${schema ? `"${schema}".` : ''}comment`)).rows[0] as { n: number | string }).n), 0);
});

for (const schema of [undefined, TEST_SCHEMA]) test(`postgres${schema ? ' (own schema)' : ''}: a body whose key is not a version is persisted, readable by a fresh adapter, and swept`, async () => {
  const { pool } = await freshPglite(schema);
  const opts = schema === undefined ? {} : { schema };
  const first = createPostgresAdapter(pool, opts);
  await first.bodies.put('art_x/proposal-1', '<p>proposal</p>');
  // A second adapter instance shares no memory with the first: the body must be in the database.
  const second = createPostgresAdapter(pool, opts);
  assert.equal(await second.bodies.get('art_x/proposal-1'), '<p>proposal</p>');
  await first.bodies.put('art_x/proposal-1', '<p>edited</p>');
  assert.equal(await second.bodies.get('art_x/proposal-1'), '<p>edited</p>');
  assert.equal(await second.bodies.removeArtifact('art_x' as never), 1);
  assert.equal(await first.bodies.get('art_x/proposal-1'), null);
  await assert.rejects(() => first.bodies.put('no-slash', 'x'), (error: any) => error.code === 'invalid');
});

test('supabase: a body whose key is not a version fails loudly instead of being buffered and lost', async () => {
  const { client } = await freshSupabaseDb();
  const a = createSupabaseAdapter(client);
  await assert.rejects(() => a.bodies.put('art_x/proposal-1', 'x'), (error: any) => error.code === 'unsupported');
  await assert.rejects(() => a.bodies.get('art_x/proposal-1'), (error: any) => error.code === 'unsupported');
});

test('a host that wires nothing extra still deletes: the sweeps are optional ports', async () => {
  const a = createMemoryAdapter();
  const deps: Deps = { store: a.store, bodies: a.bodies, comments: { listThreads: a.comments.listThreads, getThread: a.comments.getThread, putThread: a.comments.putThread }, runtime: runtime() };
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  assert.deepEqual(await deleteArtifact(deps, { id: meta.id, by: 'alex' }), { bodiesDeleted: 1 });
});
