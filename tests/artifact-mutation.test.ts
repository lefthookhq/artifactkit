/**
 * How a write changes an artifact: which changes mint a version, how an unknown version is refused, what a
 * mutation reads, and what happens when the store refuses a commit because someone else wrote first.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArtifactTools, type ToolResult } from '../src/mcp/tools.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { createApiHandler } from '../src/http/api.ts';
import { bearerAuth } from '../src/mcp/auth.ts';
import { Artifact, asArtifactId, type ArtifactId } from '../src/domain/artifact/artifact.ts';
import { DomainError } from '../src/domain/errors.ts';
import { DEFAULT_LIMITS } from '../src/domain/policy/contract.ts';
import {
  MAX_COMMIT_RETRIES,
  deleteArtifact,
  getArtifact,
  publishArtifact,
  setArtifactVisibility,
  shareArtifact,
  unshareArtifact,
  updateArtifact,
  type Deps,
} from '../src/application/artifacts.ts';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { nodeRuntime, collectingEvents } from '../src/adapters/runtime/node.ts';
import type { ArtifactStore } from '../src/ports/index.ts';
import { createFsAdapter } from '../src/adapters/fs/index.ts';
import { createKvAdapter } from '../src/adapters/cloudflare/kv.ts';
import { createPostgresAdapter } from '../src/adapters/postgres/index.ts';
import { createSupabaseAdapter } from '../src/adapters/supabase/index.ts';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeKv, freshPglite, freshSupabaseDb, PAGE } from './helpers.ts';

const body = (result: ToolResult) => JSON.parse(result.content[0]!.text);

/** A memory-backed mount whose body reads/writes and store writes are counted and can be interfered with. */
function mount(options: { keepsVisibility?: boolean } = {}) {
  const adapter = createMemoryAdapter(options);
  const events = collectingEvents();
  const reads: string[] = [];
  const writes: string[] = [];
  const bodies = {
    ...adapter.bodies,
    async get(key: string) { reads.push(key); return adapter.bodies.get(key); },
    async put(key: string, html: string) { writes.push(key); return adapter.bodies.put(key, html); },
  };
  const puts: { version: number; title: string }[] = [];
  /** Runs before the next commit reaches the store, once per entry: another writer getting there first. */
  const racers: (() => Promise<void>)[] = [];
  /** Throws instead of committing, for as many commits as it holds. */
  const failures: unknown[] = [];
  const wrap = <A extends [ArtifactStoreMeta, ...unknown[]]>(real: (...args: A) => Promise<void>) => async (...args: A) => {
    puts.push({ version: args[0].version, title: args[0].title });
    const racer = racers.shift();
    if (racer) await racer();
    if (failures.length) throw failures.shift();
    return real(...args);
  };
  type ArtifactStoreMeta = Parameters<ArtifactStore['put']>[0];
  /** Runs before the nth `store.get` from now (1 = the next one): a writer slipping in between a read and the write. */
  const gets = { count: 0, hook: null as null | ((n: number) => Promise<void>) };
  const store: ArtifactStore = {
    ...adapter.store,
    async get(id) { gets.count += 1; if (gets.hook) await gets.hook(gets.count); return adapter.store.get(id); },
    put: wrap(adapter.store.put.bind(adapter.store)),
    ...(adapter.store.putWithBodies ? { putWithBodies: wrap(adapter.store.putWithBodies.bind(adapter.store)) } : {}),
  };
  const deps: Deps = {
    store,
    bodies,
    comments: adapter.comments,
    state: adapter.state,
    caps: { grants: adapter.grants, docs: adapter.docs },
    runtime: nodeRuntime({ secret: 'test-secret-value-0123456789', events }),
  };
  /** The same artifact through a view that does not count or race, for the interfering writer. */
  const quiet: Deps = { ...deps, store: adapter.store, bodies: adapter.bodies };
  return { deps, quiet, store: adapter.store, events, reads, writes, puts, racers, failures, gets };
}

const withVersions = async (m: ReturnType<typeof mount>, count: number) => {
  const { meta } = await publishArtifact(m.deps, { title: 'T', html: PAGE, owner: 'alex' });
  for (let v = 1; v < count; v += 1) {
    await updateArtifact(m.deps, { id: meta.id, by: 'alex', expectedVersion: v, html: PAGE.replace('Hello', `Hello ${v + 1}`) });
  }
  m.reads.length = 0; m.writes.length = 0; m.puts.length = 0; m.events.seen.length = 0;
  return meta.id;
};

/* ── 1. a title or description alone does not mint a version ────────────────────────────────────────────── */

test('a title alone is a metadata-only commit: same version, same bodies, one update event at the unchanged version', async () => {
  const m = mount();
  const id = await withVersions(m, 3);
  const before = await m.store.get(id);

  const result = await updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 3, title: 'Renamed' });
  assert.equal(result.version, 3);
  assert.equal(result.title, 'Renamed');
  assert.equal(result.versions.length, 3);
  assert.deepEqual(result.versions, before!.versions, 'no version was added or rewritten');
  assert.deepEqual(m.writes, [], 'no body was written');
  assert.equal((await m.store.get(id))?.title, 'Renamed');
  assert.deepEqual(m.events.seen, [{ type: 'artifact.updated', id, version: 3, by: 'alex' }]);
  assert.equal((await getArtifact(m.deps, id)).html, PAGE.replace('Hello', 'Hello 3'));
});

test('a description alone, and an unchanged page resent with a new title, are metadata-only too', async () => {
  const m = mount();
  const id = await withVersions(m, 2);

  const described = await updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 2, description: 'Why this exists' });
  assert.equal(described.version, 2);
  assert.equal(described.description, 'Why this exists');

  const sameHtml = PAGE.replace('Hello', 'Hello 2');
  const retitled = await updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 2, html: sameHtml, title: 'Again' });
  assert.equal(retitled.version, 2, 'the page was resent byte for byte');
  assert.equal(retitled.title, 'Again');
  assert.deepEqual(m.writes, []);
});

test('an update that changes nothing writes nothing and emits nothing, but is still version-guarded', async () => {
  const m = mount();
  const id = await withVersions(m, 2);
  const before = await m.store.get(id);

  const same = await updateArtifact(m.deps, {
    id, by: 'alex', expectedVersion: 2, html: PAGE.replace('Hello', 'Hello 2'), title: 'T', description: '',
  });
  assert.deepEqual(same, before);
  assert.deepEqual(m.puts, [], 'the store was not written');
  assert.deepEqual(m.writes, []);
  assert.deepEqual(m.events.seen, []);

  await assert.rejects(updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 1, title: 'T' }), (e: unknown) => e instanceof DomainError && e.code === 'conflict');
  await assert.rejects(updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 1, title: 'New' }), (e: unknown) => e instanceof DomainError && e.code === 'conflict');
});

test('a changed page still mints a version, whether sent whole or as edits, and a title rides along', async () => {
  const m = mount();
  const id = await withVersions(m, 1);
  const whole = await updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'Whole'), title: 'With page' });
  assert.deepEqual([whole.version, whole.title, whole.versions.length], [2, 'With page', 2]);
  const edited = await updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 2, edits: [{ oldStr: 'Whole', newStr: 'Edited' }] });
  assert.equal(edited.version, 3);
  assert.deepEqual((m.events.seen as { version?: number }[]).map((e) => e.version), [2, 3]);
  assert.equal((await getArtifact(m.deps, id, 1)).html, PAGE, 'earlier versions are intact');
});

test('a changed declaration still mints a version; the same declaration resent does not', async () => {
  const m = mount();
  const { meta } = await publishArtifact(m.deps, { title: 'T', html: PAGE, owner: 'alex', capabilities: { db: {} } });
  const same = await updateArtifact(m.deps, { id: meta.id, by: 'alex', expectedVersion: 1, capabilities: { db: {} } });
  assert.equal(same.version, 1, 'the declaration is what it was');
  const changed = await updateArtifact(m.deps, { id: meta.id, by: 'alex', expectedVersion: 1, capabilities: { db: {}, user: {} } });
  assert.equal(changed.version, 2);
});

test('a metadata-only change keeps the owner rule, and an admin grant still works through `authorised`', async () => {
  const m = mount();
  const id = await withVersions(m, 1);
  await assert.rejects(updateArtifact(m.deps, { id, by: 'mallory', expectedVersion: 1, title: 'Mine now' }), (e: unknown) => e instanceof DomainError && e.code === 'forbidden');
  const granted = await updateArtifact(m.deps, { id, by: 'bea', expectedVersion: 1, title: 'By an admin', authorised: true });
  assert.equal(granted.title, 'By an admin');
  assert.equal(granted.version, 1);
});

test('through the tool: artifact_update with only a title keeps the version', async () => {
  const m = mount();
  const tools = createArtifactTools(m.deps, { auth: anonymousAuth('alex'), baseUrl: 'https://kit.example' });
  const created = body(await tools.call('artifact_publish', { title: 'T', html: PAGE }));
  const renamed = body(await tools.call('artifact_update', { id: created.id, expectedVersion: 1, title: 'Renamed' }));
  assert.deepEqual([renamed.version, renamed.title], [1, 'Renamed']);
  const next = body(await tools.call('artifact_update', { id: created.id, expectedVersion: 1, html: PAGE.replace('Hello', 'Bye') }));
  assert.equal(next.version, 2, 'the version it answered is the one to pass next');
});

test('domain: change() reports what it did; update() still always mints', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const id = asArtifactId('art_0000000000000001');
  const make = () => Artifact.create({ id, title: 'T', html: PAGE, owner: 'alex', now, limits: DEFAULT_LIMITS });
  const base = { expectedVersion: 1, by: 'alex', now, limits: DEFAULT_LIMITS };

  const a = make();
  assert.deepEqual([a.change({ ...base, title: 'N' }).version, a.change({ ...base, title: 'N' }).changed, a.version], [null, false, 1]);
  assert.equal(make().change({ ...base, html: PAGE.replace('Hello', 'Hi') }).version?.version, 2);
  assert.equal(make().update({ ...base, html: PAGE }).version, 2, 'the primitive is unchanged: an identical page is still a new version');
});

/* ── 2. an unknown version is a domain not_found ───────────────────────────────────────────────────────── */

test('an unknown version is a not_found DomainError from getArtifact, with the message it always had', async () => {
  const m = mount();
  const id = await withVersions(m, 2);
  for (const version of [0, 3, 9, 1.5, -1]) {
    await assert.rejects(getArtifact(m.deps, id, version), (e: unknown) => {
      assert.ok(e instanceof DomainError, `version ${version} should be a DomainError`);
      assert.equal(e.code, 'not_found');
      assert.equal(e.message, `Artifact ${id} has no version ${version}`);
      return true;
    });
  }
  assert.equal((await getArtifact(m.deps, id, 1)).meta.version, 2, 'a known earlier version reads');
});

test('an unknown version through artifact_get is a not_found tool error, and a 404 over REST', async () => {
  const m = mount();
  const id = await withVersions(m, 1);
  const tools = createArtifactTools(m.deps, { auth: anonymousAuth('alex'), baseUrl: 'https://kit.example' });
  let seen: unknown;
  const hosted = createArtifactTools(m.deps, { auth: anonymousAuth('alex'), baseUrl: 'https://kit.example', responses: { failure: ({ error }) => { seen = error; return undefined; } } });
  const refused = await tools.call('artifact_get', { id, version: 9 });
  assert.equal(refused.isError, true);
  assert.equal(body(refused).error, 'not_found');
  await hosted.call('artifact_get', { id, version: 9 });
  assert.ok(seen instanceof DomainError, 'a host handling failures receives a DomainError, not a plain Error');

  const api = createApiHandler({ deps: m.deps, auth: bearerAuth({ tok: 'alex' }), baseUrl: 'https://kit.example' });
  const response = await api(new Request(`https://kit.example/api/artifacts/${id}?version=9`, { headers: { authorization: 'Bearer tok' } }));
  assert.equal(response.status, 404);
});

/* ── 5. a commit the store refuses because someone else wrote first ─────────────────────────────────────── */

test('a share that races a content update commits on the second read instead of failing', async () => {
  const m = mount();
  const id = await withVersions(m, 1);
  m.racers.push(async () => { await updateArtifact(m.quiet, { id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'Raced') }); });

  const shared = await shareArtifact(m.deps, { id, by: 'alex' });
  assert.equal(shared.meta.version, 2, 'it was applied to what is stored now');
  const stored = await m.store.get(id);
  assert.equal(stored?.shareToken, shared.token);
  assert.equal(stored?.version, 2);
  assert.equal(m.puts.length, 2, 'refused once, then committed');
  assert.equal((await getArtifact(m.deps, id)).html, PAGE.replace('Hello', 'Raced'), 'the other writer\'s page survived');
  assert.deepEqual(m.events.seen.filter((e) => e.type === 'artifact.shared').length, 1, 'the event of the refused attempt was never published');
});

test('a title change that races a share rotation, and a visibility change that races an update, both apply cleanly', async () => {
  const m = mount({ keepsVisibility: true });
  const id = await withVersions(m, 1);
  await shareArtifact(m.deps, { id, by: 'alex' });
  m.puts.length = 0;
  m.racers.push(async () => { await shareArtifact(m.quiet, { id, by: 'alex', rotate: true }); });
  const renamed = await updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 1, title: 'Renamed' });
  assert.equal(renamed.title, 'Renamed');
  assert.equal((await m.store.get(id))?.shareToken, renamed.shareToken, 'the rotated link was not reverted');

  m.racers.push(async () => { await updateArtifact(m.quiet, { id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'Two') }); });
  const team = await setArtifactVisibility(m.deps, { id, by: 'alex', visibility: 'team' });
  assert.deepEqual([team.changed, team.meta.version, team.meta.visibility], [true, 2, 'team']);
});

test('a rename that lands between another update\'s read and write is not overwritten by it', async () => {
  const m = mount();
  const id = await withVersions(m, 1);
  m.racers.push(async () => { await updateArtifact(m.quiet, { id, by: 'alex', expectedVersion: 1, title: 'Renamed by someone else' }); });

  const updated = await updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'New page') });
  const stored = await m.store.get(id);
  assert.deepEqual([stored?.version, stored?.title], [2, 'Renamed by someone else']);
  assert.equal(updated.title, 'Renamed by someone else', 'the retry applied the page to what was stored, title included');
  assert.equal(m.puts.length, 2);
  assert.equal((await getArtifact(m.deps, id)).html, PAGE.replace('Hello', 'New page'));
});

test('two renames in the same instant are told apart: updatedAt moves strictly forward on a fixed clock', async () => {
  const m = mount();
  const fixed = { ...m.deps, runtime: { ...m.deps.runtime, now: () => new Date('2026-06-01T00:00:00.000Z') } };
  const { meta } = await publishArtifact(fixed, { title: 'T', html: PAGE, owner: 'alex' });
  const a = await updateArtifact(fixed, { id: meta.id, by: 'alex', expectedVersion: 1, title: 'A' });
  const b = await updateArtifact(fixed, { id: meta.id, by: 'alex', expectedVersion: 1, title: 'B' });
  assert.ok(a.updatedAt > meta.updatedAt && b.updatedAt > a.updatedAt, [meta.updatedAt, a.updatedAt, b.updatedAt].join(' < '));
});

test('a store that ignores expectUpdatedAt is still covered by a re-read just before the write', async () => {
  const m = mount();
  const id = await withVersions(m, 1);
  const ignoring = (put: ArtifactStore['put']): ArtifactStore['put'] => (meta, options) => put(meta, options && { ...options, expectUpdatedAt: undefined as never });
  const store: ArtifactStore = {
    ...m.deps.store,
    put: ignoring(m.deps.store.put),
    ...(m.deps.store.putWithBodies ? { putWithBodies: (meta, bodies, options) => m.deps.store.putWithBodies!(meta, bodies, options && { ...options, expectUpdatedAt: undefined as never }) } : {}),
  };
  const deps = { ...m.deps, store };
  // The second read of the row is the re-read: someone renames in front of it.
  m.gets.count = 0;
  m.gets.hook = async (n) => { if (n === 2) { m.gets.hook = null; await updateArtifact(m.quiet, { id, by: 'alex', expectedVersion: 1, title: 'Renamed first' }); } };
  const updated = await updateArtifact(deps, { id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'Later') });
  assert.deepEqual([updated.version, updated.title], [2, 'Renamed first']);
});

test('a change that truly conflicts still surfaces as a conflict: a stale expectedVersion is not retried', async () => {
  const m = mount();
  const id = await withVersions(m, 1);
  m.racers.push(async () => { await updateArtifact(m.quiet, { id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'Theirs') }); });

  await assert.rejects(
    updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'Mine') }),
    (e: unknown) => e instanceof DomainError && e.code === 'conflict' && e.detail.currentVersion === 2 && e.detail.expectedVersion === 1,
  );
  assert.equal(m.puts.length, 1, 'the second read found the domain conflict before it reached the store');
  assert.equal((await getArtifact(m.deps, id)).html, PAGE.replace('Hello', 'Theirs'));
});

test(`retries are bounded: ${MAX_COMMIT_RETRIES} more reads, then the store's conflict surfaces`, async () => {
  assert.equal(MAX_COMMIT_RETRIES, 3);
  const m = mount();
  const id = await withVersions(m, 1);
  // A writer that gets in ahead of every attempt.
  for (let i = 0; i < 10; i += 1) {
    m.racers.push(async () => { await updateArtifact(m.quiet, { id, by: 'alex', expectedVersion: (await m.store.get(id))!.version, html: PAGE.replace('Hello', `Racer ${i}`) }); });
  }
  await assert.rejects(shareArtifact(m.deps, { id, by: 'alex' }), (e: unknown) => e instanceof DomainError && e.code === 'conflict');
  assert.equal(m.puts.length, MAX_COMMIT_RETRIES + 1);
  assert.equal((await m.store.get(id))?.shareToken, null, 'nothing was shared');
});

test('only a conflict is retried: another failure from the store surfaces at once', async () => {
  const m = mount();
  const id = await withVersions(m, 1);
  m.failures.push(new DomainError('unavailable', 'store is down'));
  await assert.rejects(shareArtifact(m.deps, { id, by: 'alex' }), (e: unknown) => e instanceof DomainError && e.code === 'unavailable');
  assert.equal(m.puts.length, 1);
  m.failures.push(new Error('boom'));
  await assert.rejects(shareArtifact(m.deps, { id, by: 'alex' }), /boom/);
  assert.equal(m.puts.length, 2);
});

/* ── 6. what a mutation reads ──────────────────────────────────────────────────────────────────────────── */

test('share, unshare, visibility, delete and the list read no page body at all', async () => {
  const m = mount({ keepsVisibility: true });
  const id = await withVersions(m, 5);
  const tools = createArtifactTools(m.deps, { auth: anonymousAuth('alex'), baseUrl: 'https://kit.example' });

  await shareArtifact(m.deps, { id, by: 'alex' });
  await unshareArtifact(m.deps, { id, by: 'alex' });
  await setArtifactVisibility(m.deps, { id, by: 'alex', visibility: 'team' });
  await tools.call('artifact_share', { id });
  await tools.call('artifact_unshare', { id });
  await tools.call('artifact_list', {});
  assert.deepEqual(m.reads, []);
  assert.deepEqual(m.writes, []);

  await deleteArtifact(m.deps, { id, by: 'alex' });
  assert.deepEqual(m.reads, []);
  assert.equal(await m.store.get(id), null);
});

test('an update reads the newest body only; a read of one version reads that one body', async () => {
  const m = mount();
  const id = await withVersions(m, 5);
  await updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 5, edits: [{ oldStr: 'Hello 5', newStr: 'Hello six' }] });
  assert.deepEqual(m.reads, [`${id}/5`]);
  assert.deepEqual(m.writes, [`${id}/6`], 'only the new version is written');

  m.reads.length = 0;
  assert.match((await getArtifact(m.deps, id, 2)).html, /Hello 2/);
  assert.deepEqual(m.reads, [`${id}/2`]);
  m.reads.length = 0;
  await getArtifact(m.deps, id);
  assert.deepEqual(m.reads, [`${id}/6`]);
});

test('every earlier version is intact after metadata and content writes', async () => {
  const m = mount({ keepsVisibility: true });
  const id = await withVersions(m, 4);
  const snapshot = async () => Promise.all([1, 2, 3, 4].map(async (v) => (await getArtifact(m.deps, id, v)).html));
  const before = await snapshot();
  await shareArtifact(m.deps, { id, by: 'alex' });
  await setArtifactVisibility(m.deps, { id, by: 'alex', visibility: 'team' });
  await updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 4, title: 'Renamed' });
  assert.deepEqual(await snapshot(), before);
  await updateArtifact(m.deps, { id, by: 'alex', expectedVersion: 4, html: PAGE.replace('Hello', 'Five') });
  assert.deepEqual((await snapshot()), before);
});

test('domain: a partly loaded aggregate offers only the bodies it holds, and refuses to read the rest', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const id: ArtifactId = asArtifactId('art_0000000000000001');
  const made = Artifact.create({ id, title: 'T', html: PAGE, owner: 'alex', now, limits: DEFAULT_LIMITS });
  made.update({ expectedVersion: 1, by: 'alex', now, limits: DEFAULT_LIMITS, html: PAGE.replace('Hello', 'Two') });
  const meta = made.snapshot();
  const partial = Artifact.rehydrate({ ...meta, versions: meta.versions.map((v) => ({ ...v, html: v.version === 2 ? 'latest' : null })) });
  assert.deepEqual(partial.bodies().map((b) => b.key), [`${id}/2`], 'a body that was never loaded is never offered for writing');
  assert.equal(partial.htmlAt(), 'latest');
  assert.throws(() => partial.htmlAt(1), /not loaded/);
  assert.throws(() => partial.htmlAt(7), (e: unknown) => e instanceof DomainError && e.code === 'not_found');
});

/* ── the guard against a stale rename, on every stock store ────────────────────────────────────────────── */

type Made = { store: ArtifactStore; deps: Deps };
const runtime = () => nodeRuntime({ secret: 'test-secret-value-0123456789' });
const stores: { name: string; atomicGuard: boolean; make: () => Promise<Made> }[] = [
  { name: 'memory', atomicGuard: true, make: async () => { const a = createMemoryAdapter(); return { store: a.store, deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } }; } },
  { name: 'fs', atomicGuard: true, make: async () => { const a = createFsAdapter(await mkdtemp(join(tmpdir(), 'artifactkit-mut-'))); return { store: a.store, deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } }; } },
  { name: 'cloudflare-kv', atomicGuard: true, make: async () => { const a = createKvAdapter(fakeKv()); return { store: a.store, deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } }; } },
  { name: 'postgres (pglite)', atomicGuard: true, make: async () => { const { pool } = await freshPglite(); const a = createPostgresAdapter(pool); return { store: a.store, deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } }; } },
  { name: 'postgres with visibility', atomicGuard: true, make: async () => { const { pool } = await freshPglite(); const a = createPostgresAdapter(pool, { keepsVisibility: true }); return { store: a.store, deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } }; } },
  { name: 'supabase', atomicGuard: false, make: async () => { const { client } = await freshSupabaseDb(); const a = createSupabaseAdapter(client); return { store: a.store, deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } }; } },
];

for (const { name, atomicGuard, make } of stores) {
  test(`[${name}] a rename is a metadata-only commit, and ${atomicGuard ? 'a rename that lands mid-write is not overwritten' : 'the store keeps a rename across a later page update'}`, async () => {
    const { store, deps } = await make();
    const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
    const renamed = await updateArtifact(deps, { id: meta.id, by: 'alex', expectedVersion: 1, title: 'Renamed', description: 'Described' });
    assert.deepEqual([renamed.version, renamed.versions.length], [1, 1]);
    const stored = await store.get(meta.id);
    assert.deepEqual([stored?.title, stored?.description, stored?.version, stored?.versions.length], ['Renamed', 'Described', 1, 1]);
    assert.ok(stored!.updatedAt > meta.updatedAt || stored!.updatedAt === meta.updatedAt, 'readable timestamps');
    assert.equal((await getArtifact(deps, meta.id)).html, PAGE);

    if (atomicGuard) {
      // Someone renames between this writer's read and its write.
      let armed = true;
      // Another process: it does not hold this process's lock.
      const other: Deps = { ...deps, runtime: { ...deps.runtime, lock: undefined as never } };
      delete (other.runtime as { lock?: unknown }).lock;
      const racing: Deps = { ...deps, store: {
        ...store,
        async put(m, o) { if (armed) { armed = false; await updateArtifact(other, { id: meta.id, by: 'alex', expectedVersion: 1, title: 'Raced' }); } return store.put(m, o); },
        ...(store.putWithBodies ? { async putWithBodies(m, b, o) { if (armed) { armed = false; await updateArtifact(other, { id: meta.id, by: 'alex', expectedVersion: 1, title: 'Raced' }); } return store.putWithBodies!(m, b, o); } } : {}),
      } as ArtifactStore };
      const updated = await updateArtifact(racing, { id: meta.id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'Fresh') });
      assert.deepEqual([updated.version, updated.title], [2, 'Raced']);
      assert.deepEqual([(await store.get(meta.id))?.title, (await store.get(meta.id))?.version], ['Raced', 2]);
    } else {
      const next = await updateArtifact(deps, { id: meta.id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'Fresh') });
      assert.deepEqual([next.version, next.title], [2, 'Renamed']);
    }
  });
}
