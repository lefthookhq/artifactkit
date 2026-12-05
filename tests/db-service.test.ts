/**
 * `createDbService` behaviours that a review of the runtime PR found broken: lease renewal, visibility
 * under a native page limit, per-collection quota in a batch, and a lost conditional remove in a
 * non-atomic batch. Each test names the user-visible rule, not the function.
 */

import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { docStoreOverState } from '../src/adapters/docstore/over-state.ts';
import { createPostgresAdapter } from '../src/adapters/postgres/index.ts';
import { createDbService, type DbActor } from '../src/application/db.ts';
import type { DocStore } from '../src/ports/index.ts';
import { freshPglite } from './helpers.ts';

const owner: DbActor = { artifactId: 'art_1', principalId: 'owner', level: 'owner', rules: [] };

function clockAt(start: string) {
  let t = Date.parse(start);
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
}

describe('acquire: a cooperative lease', () => {
  it('a renewal extends the stored expiry, so a rival stays locked out until the renewed lease ends', async () => {
    const clock = clockAt('2026-01-01T00:00:00.000Z');
    const svc = createDbService({ docs: createMemoryAdapter().docs, clock });
    assert.equal((await svc.acquire(owner, 'locks/l', { holder: 'a', ttlMs: 10_000 })).acquired, true);
    clock.advance(5_000);
    const renewed = await svc.acquire(owner, 'locks/l', { holder: 'a', ttlMs: 10_000 });
    assert.equal(renewed.acquired, true);
    clock.advance(7_000); // 12s after the first grant: past the old expiry, inside the renewed one
    const rival = await svc.acquire(owner, 'locks/l', { holder: 'b', ttlMs: 10_000 });
    assert.equal(rival.acquired, false, 'the renewed lease is still live');
    assert.equal(rival.expiresAt, new Date(Date.parse('2026-01-01T00:00:15.000Z')).toISOString());
  });

  it('after expiry exactly one holder wins: the winner is stored, so the next rival is refused', async () => {
    const clock = clockAt('2026-01-01T00:00:00.000Z');
    const svc = createDbService({ docs: createMemoryAdapter().docs, clock });
    await svc.acquire(owner, 'locks/l', { holder: 'a', ttlMs: 1_000 });
    clock.advance(5_000);
    assert.equal((await svc.acquire(owner, 'locks/l', { holder: 'b', ttlMs: 60_000 })).acquired, true);
    assert.equal((await svc.acquire(owner, 'locks/l', { holder: 'c', ttlMs: 60_000 })).acquired, false);
    assert.equal((await svc.acquire(owner, 'locks/l', { holder: 'b', ttlMs: 60_000 })).acquired, true);
  });

  it('an ordinary write to a leased document keeps the lease', async () => {
    const clock = clockAt('2026-01-01T00:00:00.000Z');
    const svc = createDbService({ docs: createMemoryAdapter().docs, clock });
    await svc.acquire(owner, 'locks/l', { holder: 'a', ttlMs: 60_000 });
    await svc.set(owner, 'locks/l', { note: 'x' });
    assert.equal((await svc.acquire(owner, 'locks/l', { holder: 'b' })).acquired, false);
  });
});

describe('native query pagination under per-document read rules', () => {
  const viewer: DbActor = {
    artifactId: 'art_v',
    principalId: 'viewer',
    level: 'view',
    rules: [
      { path: 'tasks/a', read: 'owner' },
      { path: 'tasks/b', read: 'owner' },
    ],
  };

  test('a limit does not lose a readable document behind unreadable ones', async () => {
    const { pool } = await freshPglite();
    const docs = createPostgresAdapter(pool).docs;
    assert.equal(docs.capabilities.nativeQuery, true);
    const svc = createDbService({ docs, clock: clockAt('2026-01-01T00:00:00.000Z') });
    const writer = { ...owner, artifactId: 'art_v' };
    for (const id of ['a', 'b', 'c']) await svc.set(writer, `tasks/${id}`, { n: 1 });
    const unlimited = await svc.query(viewer, 'tasks', {});
    assert.deepEqual(unlimited.docs.map((d) => d.id), ['c']);
    const limited = await svc.query(viewer, 'tasks', { limit: 1 });
    assert.deepEqual(limited.docs.map((d) => d.id), ['c'], 'the readable document is still returned');
    assert.equal(limited.nextCursor, undefined);
  });

  test('paging through a collection with hidden rows interleaved matches the in-memory store', async () => {
    const { pool } = await freshPglite();
    const native = createDbService({ docs: createPostgresAdapter(pool).docs, clock: clockAt('2026-01-01T00:00:00.000Z') });
    const memory = createDbService({ docs: createMemoryAdapter().docs, clock: clockAt('2026-01-01T00:00:00.000Z') });
    const rules = Array.from({ length: 30 }, (_, i) => i).filter((i) => i % 3 !== 0).map((i) => ({ path: `items/i${String(i).padStart(2, '0')}`, read: 'owner' as const }));
    const seer: DbActor = { artifactId: 'art_p', principalId: 'viewer', level: 'view', rules };
    const writer = { ...owner, artifactId: 'art_p' };
    for (const svc of [native, memory]) for (let i = 0; i < 30; i++) await svc.set(writer, `items/i${String(i).padStart(2, '0')}`, { n: i % 4 });
    for (const limit of [1, 2, 3, 4]) {
      for (const orderBy of [undefined, { field: 'n', dir: 'desc' }]) {
        const seen: string[][] = [];
        for (const svc of [native, memory]) {
          const ids: string[] = [];
          let cursor: unknown;
          for (let i = 0; i < 40; i++) {
            const page = await svc.query(seer, 'items', { limit, ...(orderBy ? { orderBy } : {}), ...(cursor ? { cursor } : {}) });
            ids.push(...page.docs.map((d) => d.id));
            cursor = page.nextCursor;
            if (!cursor) break;
          }
          seen.push(ids);
        }
        assert.equal(seen[0]?.length, 10, `limit ${limit}`);
        assert.deepEqual(seen[0], seen[1], `limit ${limit} ${JSON.stringify(orderBy)}`);
      }
    }
  });
});

describe('batch planning', () => {
  it('refuses a batch that would push one collection past maxDocsPerCollection, writing nothing', async () => {
    const docs = docStoreOverState(createMemoryAdapter().state, { maxDocsPerCollection: 3 });
    const svc = createDbService({ docs, clock: clockAt('2026-01-01T00:00:00.000Z') });
    await svc.set(owner, 'c/x1', {});
    await assert.rejects(
      svc.batch(owner, ['y1', 'y2', 'y3'].map((id) => ({ op: 'set' as const, path: `c/${id}`, data: {} }))),
      (e: { code?: string }) => e.code === 'quota_exceeded',
    );
    assert.equal((await svc.query(owner, 'c')).docs.length, 1, 'nothing was written and the collection is still readable');
  });

  it('counts a delete in the same batch against the same collection, and other collections separately', async () => {
    const docs = docStoreOverState(createMemoryAdapter().state, { maxDocsPerCollection: 3 });
    const svc = createDbService({ docs, clock: clockAt('2026-01-01T00:00:00.000Z') });
    for (const id of ['x1', 'x2', 'x3']) await svc.set(owner, `c/${id}`, {});
    const res = await svc.batch(owner, [
      { op: 'delete', path: 'c/x1' },
      { op: 'set', path: 'c/x4', data: {} },
      { op: 'set', path: 'd/a', data: {} },
      { op: 'set', path: 'd/b', data: {} },
    ]);
    assert.equal(res.applied, 4);
    assert.equal((await svc.query(owner, 'c')).docs.length, 3);
  });

  describe('the artifact-wide cap counts net growth, not creations', () => {
    /** A store that reports the artifact as full (25,000 documents) whatever the batch does. */
    const full = () => {
      const base = createMemoryAdapter().docs;
      return { ...base, count: async () => 25_000 } as DocStore;
    };

    it('a batch that deletes one document and creates another at the cap is allowed: the count does not grow', async () => {
      const docs = full();
      const svc = createDbService({ docs, clock: clockAt('2026-01-01T00:00:00.000Z') });
      // The full store refuses single creates, so seed through the store itself.
      await docs.put('art_1', { path: 'c/old', data: { n: 1 }, version: 1, createdAt: 't', updatedAt: 't', updatedBy: 'owner' }, {});
      const res = await svc.batch(owner, [
        { op: 'delete', path: 'c/old' },
        { op: 'set', path: 'c/new', data: { n: 2 } },
      ]);
      assert.equal(res.applied, 2);
    });

    it('deleting a document and recreating it at the same path is not growth', async () => {
      const docs = full();
      const svc = createDbService({ docs, clock: clockAt('2026-01-01T00:00:00.000Z') });
      await docs.put('art_1', { path: 'c/same', data: { n: 1 }, version: 1, createdAt: 't', updatedAt: 't', updatedBy: 'owner' }, {});
      const res = await svc.batch(owner, [
        { op: 'delete', path: 'c/same' },
        { op: 'set', path: 'c/same', data: { n: 2 } },
      ]);
      assert.equal(res.applied, 2);
    });

    it('a batch whose net growth would pass the cap is still refused, and nothing is written', async () => {
      const docs = full();
      const svc = createDbService({ docs, clock: clockAt('2026-01-01T00:00:00.000Z') });
      await docs.put('art_1', { path: 'c/old', data: { n: 1 }, version: 1, createdAt: 't', updatedAt: 't', updatedBy: 'owner' }, {});
      await assert.rejects(
        svc.batch(owner, [
          { op: 'delete', path: 'c/old' },
          { op: 'set', path: 'c/a', data: {} },
          { op: 'set', path: 'c/b', data: {} },
        ]),
        (e: { code?: string }) => e.code === 'quota_exceeded',
      );
      assert.equal((await docs.get('art_1', 'c/a')), null);
      assert.notEqual(await docs.get('art_1', 'c/old'), null, 'the delete was not applied either');
    });
  });

  it('a conditional delete that loses after planning on a non-atomic store is a conflict with the partial count', async () => {
    const base = createMemoryAdapter().docs;
    const docs: DocStore = { ...base, remove: async (artifactId, path, options) => (options?.expectVersion === undefined ? base.remove(artifactId, path, options) : false) };
    const observed: string[] = [];
    const svc = createDbService({ docs, clock: clockAt('2026-01-01T00:00:00.000Z'), events: {
      async publish(batch) {
        for (const event of batch) if (event.type === 'artifact.data.changed') observed.push(event.path);
      },
    } });
    await svc.set(owner, 'c/gone', {});
    await assert.rejects(
      svc.batch(owner, [
        { op: 'set', path: 'c/new', data: { n: 1 } },
        { op: 'delete', path: 'c/gone', ifVersion: 1 },
      ]),
      (e: { code?: string; detail?: Record<string, unknown> }) => e.code === 'conflict' && e.detail?.applied === 1 && e.detail?.atomic === false,
    );
    assert.deepEqual(observed, ['c/gone', 'c/new'], 'viewers see the write committed before the conflict');
  });
});
