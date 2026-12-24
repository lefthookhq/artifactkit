/**
 * Erasing one person (docs/hosting.md). Every adapter runs the same checks over whatever email-keyed stores it
 * has: that address goes from every artifact, in any case; a similar address and everyone else stay; a second
 * run removes nothing; and nothing is reported as erased that was not.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { erasePerson, getArtifact, publishArtifact, type Deps } from '../src/application/artifacts.ts';
import { createMemoryAdapter, createMemoryAccessRequestStore, createMemoryVerificationCodeStore } from '../src/adapters/memory/index.ts';
import { createFsAdapter } from '../src/adapters/fs/index.ts';
import { createKvAdapter } from '../src/adapters/cloudflare/kv.ts';
import { createPostgresAdapter } from '../src/adapters/postgres/index.ts';
import { createSupabaseAdapter } from '../src/adapters/supabase/index.ts';
import { grantStoreOverAccess } from '../src/adapters/grants/over-access.ts';
import { nodeRuntime } from '../src/adapters/runtime/node.ts';
import { DEFAULT_ACCESS } from '../src/domain/access.ts';
import type { ThreadId, ThreadState } from '../src/domain/comment/thread.ts';
import type { PersonRemovalHook } from '../src/ports/index.ts';
import { TEST_SCHEMA, fakeKv, freshPglite, freshSupabaseDb, pgliteDb, PAGE } from './helpers.ts';

const runtime = () => nodeRuntime({ secret: 'test-secret-value-0123456789' });
const AT = '2026-01-01T00:00:00.000Z';
const GONE = 'a@ex.com';
/** Addresses that contain, or are contained in, the erased one, and LIKE/regex look-alikes. */
const STAY = ['aa@ex.com', 'a@ex.co', 'a@ex.com.example.com', 'a+1@ex.com', 'a@exxcom.example.com'];

type Env = { deps: Deps };
type Make = () => Promise<Env>;

const adapters: [string, Make, string[]][] = [
  ['memory', async () => {
    const a = createMemoryAdapter();
    return { deps: {
      store: a.store, bodies: a.bodies, comments: a.comments, access: a.access, leads: a.leads, invites: a.invites,
      codes: createMemoryVerificationCodeStore(), requests: createMemoryAccessRequestStore(), caps: { grants: a.grants }, runtime: runtime(),
    } };
  }, ['access', 'codes', 'grants', 'invites', 'leads', 'requests']],
  ['fs', async () => {
    const a = createFsAdapter(await mkdtemp(join(tmpdir(), 'artifactkit-erase-')));
    return { deps: { store: a.store, bodies: a.bodies, comments: a.comments, leads: a.leads, caps: { grants: a.grants }, runtime: runtime() } };
  }, ['grants', 'leads']],
  ['cloudflare-kv', async () => {
    const a = createKvAdapter(fakeKv());
    return { deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } };
  }, []],
  ...([undefined, TEST_SCHEMA].map((schema): [string, Make, string[]] => [`postgres (pglite${schema ? ', own schema' : ''})`, async () => {
    const { pool } = await freshPglite(schema);
    const t = (name: string) => (schema === undefined ? name : `"${schema}".${name}`);
    await pool.query(`truncate ${t('artifact_invite')}, ${t('artifact_view')} cascade`);
    const a = createPostgresAdapter(pool, schema === undefined ? {} : { schema });
    return { deps: { store: a.store, bodies: a.bodies, comments: a.comments, invites: a.invites, caps: { grants: a.grants }, runtime: runtime() } };
  }, ['grants', 'invites']])),
  ['supabase (pglite)', async () => {
    const { client, db } = await freshSupabaseDb();
    await db.exec('truncate artifactkit.artifact_access, artifactkit.artifact_lead cascade');
    const a = createSupabaseAdapter(client);
    return { deps: { store: a.store, bodies: a.bodies, comments: a.comments, access: a.access, leads: a.leads, caps: { grants: a.grants }, runtime: runtime() } };
  }, ['access', 'grants', 'leads']],
];

const thread = (artifactId: string, id: string): ThreadState => ({
  id: id as ThreadId, artifactId, anchor: { anchorId: null, anchorText: null, version: 1 }, status: 'open',
  comments: [{ id: `${id}_c1`, authorId: GONE, authorName: GONE, body: 'Nice', origin: null, createdAt: AT }],
  createdAt: AT, resolvedAt: null,
});

async function seed(deps: Deps, id: string, email: string, n: number): Promise<void> {
  if (deps.caps?.grants) await deps.caps.grants.put({ artifactId: id, subject: { kind: 'email', email }, level: 'view', createdAt: AT, createdBy: 'alex' });
  if (deps.leads) await deps.leads.record({ artifactId: id as never, email, version: 1, capturedAt: AT });
  if (deps.invites) {
    const tokenHash = `hash_${id}_${n}`;
    await deps.invites.record({ artifactId: id, email, role: 'viewer', tokenHash, expiresAt: null });
    await deps.invites.recordView({ artifactId: id, tokenHash, source: 'link' });
  }
  if (deps.requests) await deps.requests.put({ artifactId: id, email, status: 'pending', requestedAt: AT });
}

/** Which stores still hold this exact (lower-cased) address for this artifact. */
async function holds(deps: Deps, id: string, email: string): Promise<string[]> {
  const left: string[] = [];
  const same = (value: string) => value.toLowerCase() === email;
  if (deps.access && (await deps.access.get(id as never))?.settings.grants.some((g) => same(g.email))) left.push('access');
  if (deps.caps?.grants && (await deps.caps.grants.list(id)).some((g) => g.subject.kind === 'email' && same(g.subject.email))) left.push('grants');
  if (deps.invites && (await deps.invites.list(id)).some((i) => same(i.email))) left.push('invites');
  if (deps.leads && (await deps.leads.list(id as never)).some((l) => same(l.email))) left.push('leads');
  if (deps.requests && (await deps.requests.get(id, email))) left.push('requests');
  return left.sort();
}

for (const [name, make, stores] of adapters) {
  test(`[${name}] erasePerson removes one address everywhere, in any case, and nothing else`, async () => {
    const { deps } = await make();
    const ids: string[] = [];
    const codes: { artifactId: string; email: string; code: string }[] = [];
    for (let i = 0; i < 2; i++) {
      const { meta } = await publishArtifact(deps, { title: `T${i}`, html: PAGE, owner: 'alex' });
      ids.push(meta.id);
      await seed(deps, meta.id, i === 0 ? GONE : 'A@Ex.com', 0);
      for (const [n, email] of STAY.entries()) await seed(deps, meta.id, email, n + 1);
      if (deps.codes) for (const email of [GONE, ...STAY]) codes.push({ artifactId: meta.id, email, code: (await deps.codes.issue({ artifactId: meta.id, email, ttlSeconds: 600 })).code });
      if (deps.access) {
        const grants = [GONE, ...STAY].map((email) => ({ email, role: 'commenter' as const }));
        assert.equal(await deps.access.put(meta.id, { ...DEFAULT_ACCESS, linkRole: null, captureLeads: true, grants }, null), true);
      }
      await deps.comments.putThread(thread(meta.id, `thr_000000000000000${i}`));
    }
    for (const id of ids) assert.deepEqual(await holds(deps, id, GONE), stores.filter((s) => s !== 'codes'), 'the seed reached every store');

    const result = await erasePerson(deps, { email: '  A@EX.com ' });
    assert.equal(result.partial, undefined, JSON.stringify(result.partial));
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(Object.keys(result.removed).sort(), stores);
    for (const store of stores) assert.equal(result.removed[store], store === 'invites' ? 4 : 2, `${store} count`);
    assert.ok(result.retained.some((r) => r.store === 'comments'));
    assert.ok(!JSON.stringify(result).toLowerCase().includes(GONE));

    for (const id of ids) {
      assert.deepEqual(await holds(deps, id, GONE), []);
      for (const email of STAY) assert.deepEqual(await holds(deps, id, email), stores.filter((s) => s !== 'codes'), `${email} is untouched`);
      if (deps.access) {
        const stored = (await deps.access.get(id as never))!;
        assert.equal(stored.rev, 2);
        const stale = { ...stored.settings, grants: [{ email: GONE, role: 'viewer' as const }] };
        assert.equal(await deps.access.put(id as never, stale, 1), false, 'a save based on the old rev cannot restore the grant');
        assert.equal(stored.settings.linkRole, null);
        assert.equal(stored.settings.captureLeads, true);
        assert.equal(stored.settings.grants.length, STAY.length);
      }
      assert.equal((await getArtifact(deps, id)).meta.owner, 'alex');
      assert.equal((await deps.comments.listThreads(id))[0]!.comments[0]!.body, 'Nice', 'comments are kept');
    }
    for (const { artifactId, email, code } of codes) assert.equal(await deps.codes!.consume({ artifactId, email, code }), email !== GONE);

    const again = await erasePerson(deps, { email: GONE });
    assert.deepEqual(again.removed, Object.fromEntries(stores.map((s) => [s, 0])));
    assert.equal(again.partial, undefined);
  });
}

test('an invalid address is refused before any store or hook is touched', async () => {
  const touched: string[] = [];
  const a = createMemoryAdapter();
  const deps: Deps = { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime(), personRemovalHooks: [{ name: 'crm', removePerson: async (e) => { touched.push(e); } }] };
  for (const email of ['', '   ', 'a', '@ex.com', 'a b@ex.com', 'a@ex', '%@%', `${'a'.repeat(255)}@ex.com`]) {
    await assert.rejects(() => erasePerson(deps, { email }), (error: any) => error.code === 'invalid' && error.message === 'That is not an email address');
  }
  assert.deepEqual(touched, []);
});

test('a failing store is reported without the address, and every other sweep still runs', async () => {
  const a = createMemoryAdapter();
  const seen: string[] = [];
  const hooks: PersonRemovalHook[] = [
    { name: 'mailer', removePerson: async (email) => { throw new Error(`no contact ${email.toUpperCase()} at /contacts/${encodeURIComponent(email)}`); } },
    { name: 'crm', removePerson: async (email) => { seen.push(email); return 3; } },
    { name: 'tables', removePerson: async () => {} },
  ];
  const deps: Deps = {
    store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime(), personRemovalHooks: hooks,
    access: { ...a.access, removePerson: async () => { throw new Error('access store is down'); } },
    leads: a.leads,
  };
  await a.leads.record({ artifactId: 'art_x' as never, email: GONE, version: 1, capturedAt: AT });

  const result = await erasePerson(deps, { email: ' A@ex.com' });
  assert.deepEqual(result.partial, [
    { sweep: 'access', message: 'access store is down' },
    { sweep: 'mailer', message: 'no contact [address] at /contacts/[address]' },
  ]);
  assert.deepEqual(result.removed, { leads: 1, crm: 3, tables: 0 });
  assert.deepEqual(seen, [GONE], 'a hook receives the normalised address');
});

test('a wired store without removePerson is listed as skipped, and an unwired one is not', async () => {
  const a = createMemoryAdapter();
  const { removePerson: _leads, ...leads } = a.leads;
  const { removePerson: _access, ...access } = a.access;
  const { removePerson: _grants, ...grants } = a.grants;
  const deps: Deps = { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime(), leads, access, caps: { grants } };
  const result = await erasePerson(deps, { email: GONE });
  assert.deepEqual(result.skipped, ['access', 'grants', 'leads']);
  assert.deepEqual(result.removed, {});
  assert.deepEqual(result.retained.map((r) => r.store), ['comments', 'artifacts', 'events']);
});

test('retained names the wired data that is never erased', async () => {
  const a = createMemoryAdapter();
  const deps: Deps = { store: a.store, bodies: a.bodies, comments: a.comments, state: a.state, analytics: a.analytics, caps: { docs: a.docs, assets: a.assets }, runtime: runtime() };
  const result = await erasePerson(deps, { email: GONE });
  assert.deepEqual(result.retained.map((r) => r.store), ['comments', 'artifacts', 'events', 'state', 'docs', 'assets', 'analytics']);
});

test('grants over access settings only claims what it can erase', async () => {
  const a = createMemoryAdapter();
  const { removePerson: _drop, ...bare } = a.grants;
  assert.equal(await grantStoreOverAccess(a.access).removePerson!(GONE), 0);
  assert.equal(grantStoreOverAccess(a.access, bare).removePerson, undefined);
  await a.grants.put({ artifactId: 'art_x', subject: { kind: 'email', email: GONE }, level: 'view', createdAt: AT, createdBy: 'alex' });
  assert.equal(await grantStoreOverAccess(a.access, a.grants).removePerson!(GONE), 1);
});

test('grants projected from access settings are erased when only the wrapper is wired', async () => {
  const a = createMemoryAdapter();
  const id = 'A'.repeat(22) as never;
  const grants = grantStoreOverAccess(a.access);
  const base = { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() };
  const share = async (rev: number | null) => a.access.put(id, { ...DEFAULT_ACCESS, grants: [{ email: GONE, role: 'viewer' }, { email: STAY[0]!, role: 'viewer' }] }, rev);
  await share(null);
  const alone = await erasePerson({ ...base, caps: { grants } }, { email: GONE });
  assert.deepEqual(alone.removed, { grants: 1 });
  assert.deepEqual((await grants.list(id)).map((g) => g.subject), [{ kind: 'link' }, { kind: 'email', email: STAY[0] }]);

  await share((await a.access.get(id))!.rev);
  const both = await erasePerson({ ...base, access: a.access, caps: { grants } }, { email: GONE });
  assert.deepEqual(both.removed, { access: 1, grants: 0 }, 'one grant is counted once');

  const { removePerson: _drop, ...bareAccess } = a.access;
  const unable = await erasePerson({ ...base, caps: { grants: grantStoreOverAccess(bareAccess) } }, { email: GONE });
  assert.deepEqual(unable.skipped, ['grants']);
});

test('a concurrent settings save is either applied on top or refused, never silently lost', async () => {
  const run = async (saveFirst: boolean) => {
    const a = createMemoryAdapter();
    const id = 'art_x' as never;
    await a.access.put(id, { ...DEFAULT_ACCESS, grants: [{ email: GONE, role: 'viewer' }] }, null);
    const read = (await a.access.get(id))!;
    const save = () => a.access.put(id, { ...read.settings, captureLeads: true }, read.rev);
    const erase = () => erasePerson({ store: a.store, bodies: a.bodies, comments: a.comments, access: a.access, runtime: runtime() }, { email: GONE });
    const [saved] = saveFirst ? await Promise.all([save(), erase()]) : (await Promise.all([erase(), save()])).reverse() as [boolean, unknown];
    return { saved, settings: (await a.access.get(id))!.settings };
  };
  const first = await run(true);
  assert.equal(first.saved, true);
  assert.equal(first.settings.captureLeads, true, 'the save that landed first is kept');
  assert.deepEqual(first.settings.grants, []);
  const late = await run(false);
  assert.equal(late.saved, false, 'the save from before the erasure is refused');
  assert.deepEqual(late.settings.grants, []);
});

test('supabase and postgres: a schema from before this change is a reported failure, not silent success', async () => {
  const missing = { rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'not found' } }) };
  const s = createSupabaseAdapter(missing);
  const deps: Deps = { store: s.store, bodies: s.bodies, comments: s.comments, access: s.access, leads: s.leads, caps: { grants: s.grants }, runtime: runtime() };
  const result = await erasePerson(deps, { email: GONE });
  assert.deepEqual(result.partial?.map((f) => f.sweep), ['access', 'grants', 'leads']);
  for (const failure of result.partial!) assert.match(failure.message, /schema is not installed/);
  assert.deepEqual(result.removed, {});

  const { db, client } = await freshSupabaseDb();
  await db.exec('drop function public.artifactkit_access_remove_person(text)');
  const old = createSupabaseAdapter(client);
  await assert.rejects(() => old.access.removePerson!(GONE));
  await db.exec(old.schema);
  assert.equal(await old.access.removePerson!(GONE), 0);

  // Its own database: dropping a function must not leak into the shared one.
  const { pool, db: pg } = await pgliteDb();
  await pg.exec('drop function artifactkit_grant_remove_person(text)');
  const p = createPostgresAdapter(pool);
  await assert.rejects(() => p.grants.removePerson!(GONE), /out of date/);
  await pg.exec(p.schema);
  assert.equal(await p.grants.removePerson!(GONE), 0);
});
