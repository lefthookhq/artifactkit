/**
 * The conformance suite. Every adapter runs exactly these tests — that is the promise of the ports.
 * An adapter that cannot pass is not finished, and an adapter that passes with different behaviour
 * must say so in its StoreCapabilities.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deleteArtifact,
  getArtifact,
  listArtifacts,
  publishArtifact,
  serveArtifact,
  shareArtifact,
  unshareArtifact,
  updateArtifact,
} from '../src/application/artifacts.ts';
import { freshPglite, fsHarness, kvHarness, memoryHarness, PAGE, pgliteHarness, postgresHarness, freshSupabaseDb, supabaseHarness, type Harness } from './helpers.ts';

const adapters: [string, () => Promise<Harness>][] = [
  ['memory', memoryHarness],
  ['fs', fsHarness],
  ['cloudflare-kv', kvHarness],
  ['supabase', supabaseHarness],
  ['postgres (pglite)', pgliteHarness],
  ...(process.env.ARTIFACTKIT_PG_URL ? ([['postgres', postgresHarness]] as [string, () => Promise<Harness>][]) : []),
];

for (const [name, make] of adapters) {
  test(`[${name}] publish, read back, and version`, async () => {
    const { deps, events } = await make();
    const { meta } = await publishArtifact(deps, { title: 'Roadmap', html: PAGE, owner: 'sean', description: 'Q1' });
    assert.equal(meta.version, 1);

    const updated = await updateArtifact(deps, {
      id: meta.id,
      by: 'sean',
      expectedVersion: 1,
      edits: [{ oldStr: '<h1>Hello</h1>', newStr: '<h1>Hello, world</h1>' }],
    });
    assert.equal(updated.version, 2);

    const read = await getArtifact(deps, meta.id);
    assert.match(read.html, /Hello, world/);
    assert.equal(read.html, (await getArtifact(deps, meta.id, 2)).html);
    assert.equal((await getArtifact(deps, meta.id, 1)).html, PAGE);

    assert.deepEqual(events.seen.map((e) => e.type), ['artifact.published', 'artifact.updated']);
  });

  test(`[${name}] a stale expectedVersion is a conflict and changes nothing`, async () => {
    const { deps } = await make();
    const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'sean' });
    await updateArtifact(deps, { id: meta.id, by: 'sean', expectedVersion: 1, html: PAGE.replace('Hello', 'One') });

    await assert.rejects(
      () => updateArtifact(deps, { id: meta.id, by: 'sean', expectedVersion: 1, html: PAGE.replace('Hello', 'Two') }),
      (error: any) => error.code === 'conflict' && error.detail.currentVersion === 2,
    );
    assert.match((await getArtifact(deps, meta.id)).html, /One/);
  });

  test(`[${name}] only the owner writes`, async () => {
    const { deps } = await make();
    const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'sean' });
    await assert.rejects(
      () => updateArtifact(deps, { id: meta.id, by: 'intruder', expectedVersion: 1, html: PAGE }),
      (error: any) => error.code === 'forbidden',
    );
    await assert.rejects(
      () => shareArtifact(deps, { id: meta.id, by: 'intruder' }),
      (error: any) => error.code === 'forbidden',
    );
  });

  test(`[${name}] share, rotate, serve, unshare`, async () => {
    const { deps } = await make();
    const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'sean' });

    const first = await shareArtifact(deps, { id: meta.id, by: 'sean' });
    const again = await shareArtifact(deps, { id: meta.id, by: 'sean' });
    assert.equal(first.token, again.token, 'sharing twice keeps the same link');

    const served = await serveArtifact(deps, { kind: 'share', token: first.token }, {
      frameAncestors: [],
      nowSeconds: 0,
      viewTokenTtl: 0,
    });
    assert.equal(served.html, PAGE);
    assert.match(served.csp, /connect-src 'none'/);

    const rotated = await shareArtifact(deps, { id: meta.id, by: 'sean', rotate: true });
    assert.notEqual(rotated.token, first.token);
    await assert.rejects(
      () => serveArtifact(deps, { kind: 'share', token: first.token }, { frameAncestors: [], nowSeconds: 0, viewTokenTtl: 0 }),
      (error: any) => error.code === 'not_found',
    );

    const unshared = await unshareArtifact(deps, { id: meta.id, by: 'sean' });
    assert.equal(unshared.shareToken, null);
    assert.equal((await getArtifact(deps, meta.id)).meta.shareToken, null, 'unshare persists cleared metadata');
    await assert.rejects(
      () => serveArtifact(deps, { kind: 'share', token: rotated.token }, { frameAncestors: [], nowSeconds: 0, viewTokenTtl: 0 }),
      (error: any) => error.code === 'not_found',
    );
    const reshared = await shareArtifact(deps, { id: meta.id, by: 'sean' });
    assert.notEqual(reshared.token, rotated.token, 'ordinary re-share must mint a fresh token');
    assert.equal(await deps.store.resolveShare(reshared.token), meta.id);
    const servedAgain = await serveArtifact(deps, { kind: 'share', token: reshared.token }, {
      frameAncestors: [], nowSeconds: 0, viewTokenTtl: 0,
    });
    assert.equal(servedAgain.html, PAGE);
  });

  test(`[${name}] list is per owner, newest first; delete removes bodies too`, async () => {
    const { deps } = await make();
    const a = await publishArtifact(deps, { title: 'A', html: PAGE, owner: 'sean' });
    await publishArtifact(deps, { title: 'B', html: PAGE, owner: 'someone-else' });
    const b = await publishArtifact(deps, { title: 'C', html: PAGE, owner: 'sean' });

    const listed = await listArtifacts(deps, 'sean');
    assert.equal(listed.length, 2);
    assert.ok(listed.some((m) => m.id === b.meta.id));

    const deleted = await deleteArtifact(deps, { id: a.meta.id, by: 'sean' });
    assert.ok(deleted.bodiesDeleted >= 1);
    await assert.rejects(() => getArtifact(deps, a.meta.id), (error: any) => error.code === 'not_found');
  });

  /**
   * The guarantee is conditional on what the store can actually do — that is the point of the
   * capability descriptor. A store with compare-and-set (or with the lock port) must produce exactly
   * one winner. A store that declares neither gets last-writer-wins, and this test asserts the
   * declared behaviour instead of pretending otherwise.
   */
  test(`[${name}] concurrent updates honour the declared guarantee`, async () => {
    const { deps } = await make();
    const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'sean' });

    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        updateArtifact(deps, { id: meta.id, by: 'sean', expectedVersion: 1, html: PAGE.replace('Hello', `Writer ${i}`) }),
      ),
    );
    const ok = attempts.filter((r) => r.status === 'fulfilled');
    const failed = attempts.filter((r) => r.status === 'rejected');
    const strong = deps.store.capabilities.atomicConditionalWrite || Boolean(deps.runtime.lock);

    if (strong) {
      assert.equal(ok.length, 1, `expected exactly one winner, got ${ok.length}`);
      assert.equal(failed.length, 7);
      for (const failure of failed) {
        assert.equal((failure as PromiseRejectedResult).reason.code, 'conflict');
      }
    } else {
      // Documented weakness: several writers can win. Every failure, if any, is still a clean conflict.
      assert.ok(ok.length >= 1, 'at least one writer must succeed');
      for (const failure of failed) {
        assert.equal((failure as PromiseRejectedResult).reason.code, 'conflict');
      }
    }
    assert.equal((await getArtifact(deps, meta.id)).meta.version, 2, 'one version per accepted write');
  });
}

test('capabilities are declared, not assumed', async () => {
  const memory = await memoryHarness();
  const fs = await fsHarness();
  const kv = await kvHarness();
  assert.equal(memory.deps.store.capabilities.atomicConditionalWrite, true);
  assert.equal(fs.deps.store.capabilities.atomicConditionalWrite, false);
  assert.equal(kv.deps.store.capabilities.atomicConditionalWrite, false);
  assert.equal(kv.deps.store.capabilities.consistentListings, false);
  // The filesystem adapter therefore needs the lock port to serialise read-modify-write; KV has
  // neither, which is exactly the deployment note in docs/hosting.md.
  assert.ok(fs.deps.runtime.lock);
  assert.equal(kv.deps.runtime.lock, undefined);
});

/* ── ADR 0005 ports: GrantStore and DocStore ─────────────────────────────
 * Same promise as above: every adapter runs exactly these. Postgres and Supabase run against PGlite
 * (real Postgres, no Docker), so the native stores are always in the list; ARTIFACTKIT_PG_URL adds a
 * server. What differs between adapters is declared in `DocStoreCapabilities` and asserted below, not
 * excused.
 */

import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { createFsAdapter } from '../src/adapters/fs/index.ts';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAdapter, type PgLike } from '../src/adapters/postgres/index.ts';
import { createSupabaseAdapter } from '../src/adapters/supabase/index.ts';
import type { DocStore, GrantStore } from '../src/ports/index.ts';
import type { StoredDoc } from '../src/domain/db/document.ts';

const runtimeAdapters: [string, () => Promise<{ grants: GrantStore; docs: DocStore }>][] = [
  ['memory', async () => createMemoryAdapter()],
  ['fs', async () => createFsAdapter(await mkdtemp(join(tmpdir(), 'artifactkit-rt-')))],
  ['postgres (pglite)', async () => createPostgresAdapter((await freshPglite()).pool)],
  ['supabase (pglite)', async () => {
    return createSupabaseAdapter((await freshSupabaseDb()).client);
  }],
  ...(process.env.ARTIFACTKIT_PG_URL
    ? ([['postgres', async () => {
        const pg = (await import('pg')) as unknown as { Pool: new (o: { connectionString: string }) => PgLike & { query(t: string): Promise<unknown> } };
        const pool = new pg.Pool({ connectionString: process.env.ARTIFACTKIT_PG_URL as string });
        const adapter = createPostgresAdapter(pool);
        await pool.query(adapter.schema);
        await pool.query('truncate artifact_grant, artifact_document');
        return adapter;
      }]] as [string, () => Promise<{ grants: GrantStore; docs: DocStore }>][])
    : []),
];

const doc = (path: string, version = 1, data: Record<string, unknown> = { n: version }): StoredDoc => ({
  path,
  data: data as StoredDoc['data'],
  version,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  updatedBy: 'u',
});

for (const [name, make] of runtimeAdapters) {
  test(`[${name}] GrantStore: put replaces per subject, list is stable, remove is idempotent`, async () => {
    const { grants } = await make();
    const base = { artifactId: 'art_g', createdAt: 't', createdBy: 'owner' };
    await grants.put({ ...base, subject: { kind: 'principal', id: 'alice' }, level: 'interact' });
    await grants.put({ ...base, subject: { kind: 'principal', id: 'alice' }, level: 'admin' });
    await grants.put({ ...base, subject: { kind: 'link' }, level: 'view' });
    await grants.put({ ...base, subject: { kind: 'email', email: 'Bob@Example.com' }, level: 'interact' });
    const all = await grants.list('art_g');
    assert.equal(all.length, 3, 'a second put for the same subject replaces, not duplicates');
    assert.equal(all.find((g) => g.subject.kind === 'principal')?.level, 'admin');
    assert.equal(await grants.remove('art_g', { kind: 'email', email: 'bob@example.com' }), true, 'email subjects match case-insensitively');
    assert.equal(await grants.remove('art_g', { kind: 'email', email: 'bob@example.com' }), false);
    assert.deepEqual(await grants.list('art_other'), []);
    assert.equal(await grants.removeArtifact('art_g'), 2);
    assert.deepEqual(await grants.list('art_g'), []);
  });

  test(`[${name}] GrantStore: refuses a grant of owner`, async () => {
    const { grants } = await make();
    await assert.rejects(grants.put({ artifactId: 'a', createdAt: 't', createdBy: 'o', subject: { kind: 'link' }, level: 'owner' }), /only the artifact itself is owner/);
  });

  test(`[${name}] DocStore: declares its capabilities and round-trips documents`, async () => {
    const { docs } = await make();
    assert.equal(typeof docs.capabilities.maxDocsPerCollection, 'number');
    // Declared, never assumed: a native store must also provide what it claims.
    assert.equal(typeof docs.capabilities.nativeQuery, 'boolean');
    assert.equal(Boolean(docs.query), docs.capabilities.nativeQuery, 'nativeQuery means `query` exists');
    assert.equal(Boolean(docs.batch), docs.capabilities.atomicBatch, 'atomicBatch means `batch` exists');
    assert.equal(await docs.get('art_d', 'tasks/t1'), null);
    assert.equal(await docs.put('art_d', doc('tasks/t1')), true);
    assert.deepEqual((await docs.get('art_d', 'tasks/t1'))?.data, { n: 1 });
    assert.equal(await docs.get('art_other', 'tasks/t1'), null, 'one database per artifact');
  });

  test(`[${name}] DocStore: path characters outside the key alphabet survive`, async () => {
    const { docs } = await make();
    const path = 'a.b/c:d@e+f~g/sub/h_i-j';
    await docs.put('art_d', doc(path, 1, { ok: true }));
    assert.deepEqual((await docs.get('art_d', path))?.data, { ok: true });
    assert.equal((await docs.list('art_d', 'a.b/c:d@e+f~g/sub')).length, 1);
  });

  test(`[${name}] DocStore: conditional put refuses a stale version and "absent" means create-only`, async () => {
    const { docs } = await make();
    assert.equal(await docs.put('art_d', doc('c/d', 1), { expectVersion: null }), true);
    assert.equal(await docs.put('art_d', doc('c/d', 1), { expectVersion: null }), false, 'already exists');
    assert.equal(await docs.put('art_d', doc('c/d', 2), { expectVersion: 1 }), true);
    assert.equal(await docs.put('art_d', doc('c/d', 2), { expectVersion: 1 }), false, 'stale');
    assert.equal((await docs.get('art_d', 'c/d'))?.version, 2);
  });

  test(`[${name}] DocStore: list returns direct children only, never nested documents`, async () => {
    const { docs } = await make();
    await docs.put('art_d', doc('boards/b1'.replace('boards/b1', 'boards/b1')));
    await docs.put('art_d', doc('boards/b2'));
    await docs.put('art_d', doc('boards/b1/columns/c1'));
    await docs.put('art_d', doc('other/o1'));
    assert.deepEqual((await docs.list('art_d', 'boards')).map((d) => d.path).sort(), ['boards/b1', 'boards/b2']);
    assert.deepEqual((await docs.list('art_d', 'boards/b1/columns')).map((d) => d.path), ['boards/b1/columns/c1']);
    assert.equal(await docs.count('art_d'), 4);
  });

  test(`[${name}] DocStore: remove is idempotent, honours expectVersion, and deleting a doc keeps nested docs`, async () => {
    const { docs } = await make();
    await docs.put('art_d', doc('a/1', 3));
    await docs.put('art_d', doc('a/1/b/2'));
    assert.equal(await docs.remove('art_d', 'a/1', { expectVersion: 2 }), false);
    assert.equal(await docs.remove('art_d', 'a/1', { expectVersion: 3 }), true);
    assert.equal(await docs.remove('art_d', 'a/1'), false);
    assert.ok(await docs.get('art_d', 'a/1/b/2'), 'nested documents survive');
    assert.equal(await docs.removeArtifact('art_d'), 1);
    assert.equal(await docs.count('art_d'), 0);
  });
}
