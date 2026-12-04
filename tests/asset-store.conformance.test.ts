/** The conformance suite for `AssetStore`: every adapter runs exactly these tests. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFsAssetStore } from '../src/adapters/fs/assets.ts';
import { createMemoryAssetStore } from '../src/adapters/memory/assets.ts';
import type { AssetStore, StoredAsset } from '../src/ports/index.ts';

const adapters: [string, () => Promise<{ store: AssetStore; root?: string }>][] = [
  ['memory', async () => ({ store: createMemoryAssetStore() })],
  ['fs', async () => { const root = await mkdtemp(join(tmpdir(), 'artifactkit-assets-')); return { store: createFsAssetStore(root), root }; }],
];

const A = 'art_aaaaaaaaaaaaaaaa';
const B = 'art_bbbbbbbbbbbbbbbb';
const id = (n: number) => n.toString(16).padStart(32, '0');
const asset = (n: number, size: number, at = `2026-01-0${n}T00:00:00.000Z`, type = 'image/png'): StoredAsset => ({ id: id(n), contentType: type, sizeBytes: size, createdAt: at });
const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

for (const [name, make] of adapters) {
  test(`[${name}] put, get, head: bytes and record come back exactly`, async () => {
    const { store } = await make();
    const payload = Uint8Array.from([0, 1, 2, 255, 254]);
    await store.put(A, asset(1, 5), payload);
    const got = await store.get(A, id(1));
    assert.deepEqual(got?.bytes, payload);
    assert.deepEqual(got?.asset, asset(1, 5));
    assert.deepEqual(await store.head(A, id(1)), asset(1, 5));
    assert.equal(await store.get(A, id(9)), null);
    assert.equal(await store.head(A, id(9)), null);
  });

  test(`[${name}] a stored copy is not aliased to the caller's buffer`, async () => {
    const { store } = await make();
    const payload = bytes(4, 1);
    await store.put(A, asset(1, 4), payload);
    payload.fill(9);
    assert.deepEqual((await store.get(A, id(1)))?.bytes, bytes(4, 1));
  });

  test(`[${name}] assets are per artifact: the key is <artifact>/<asset>`, async () => {
    const { store } = await make();
    await store.put(A, asset(1, 3), bytes(3));
    assert.equal(await store.get(B, id(1)), null, 'the same asset id under another artifact is not there');
    await store.put(B, asset(1, 5), bytes(5, 2));
    assert.equal((await store.get(A, id(1)))?.bytes.length, 3);
    assert.equal((await store.get(B, id(1)))?.bytes.length, 5);
    assert.equal((await store.list(A)).length, 1);
  });

  test(`[${name}] list is oldest first, ties by id; usage sums files and bytes`, async () => {
    const { store } = await make();
    await store.put(A, asset(3, 30, '2026-01-01T00:00:00.000Z'), bytes(30));
    await store.put(A, asset(2, 20, '2026-01-02T00:00:00.000Z'), bytes(20));
    await store.put(A, asset(1, 10, '2026-01-01T00:00:00.000Z'), bytes(10));
    assert.deepEqual((await store.list(A)).map((a) => a.id), [id(1), id(3), id(2)]);
    assert.deepEqual(await store.usage(A), { files: 3, bytes: 60 });
    assert.deepEqual(await store.usage(B), { files: 0, bytes: 0 });
    assert.deepEqual(await store.list(B), []);
  });

  test(`[${name}] delete is idempotent and reports whether it removed something`, async () => {
    const { store } = await make();
    await store.put(A, asset(1, 3), bytes(3));
    assert.equal(await store.delete(A, id(1)), true);
    assert.equal(await store.delete(A, id(1)), false);
    assert.equal(await store.get(A, id(1)), null);
    assert.deepEqual(await store.usage(A), { files: 0, bytes: 0 });
  });

  test(`[${name}] putting an id again replaces it`, async () => {
    const { store } = await make();
    await store.put(A, asset(1, 3), bytes(3));
    await store.put(A, asset(1, 5), bytes(5, 2));
    assert.deepEqual(await store.usage(A), { files: 1, bytes: 5 });
    assert.deepEqual((await store.get(A, id(1)))?.bytes, bytes(5, 2));
  });

  test(`[${name}] removeArtifact drops one artifact's assets and returns how many`, async () => {
    const { store } = await make();
    await store.put(A, asset(1, 1), bytes(1));
    await store.put(A, asset(2, 1), bytes(1));
    await store.put(B, asset(1, 1), bytes(1));
    assert.equal(await store.removeArtifact(A), 2);
    assert.equal(await store.removeArtifact(A), 0);
    assert.equal((await store.list(A)).length, 0);
    assert.equal((await store.list(B)).length, 1);
  });

  test(`[${name}] declares truthful capabilities`, async () => {
    const { store } = await make();
    assert.equal(store.capabilities.consistentListings, true);
    assert.ok(store.capabilities.maxObjectBytes >= 20 * 1024 * 1024, 'room for the 20 MiB contract cap');
  });
}

test('[fs] hostile ids never reach the filesystem as paths', async () => {
  const { store, root } = await adapters[1]![1]();
  for (const bad of ['../x', 'a/b', '..', '', 'A'.repeat(32), id(1) + '.bin']) {
    await assert.rejects(store.put(A, { ...asset(1, 1), id: bad }, bytes(1)), (e: { code?: string }) => e.code === 'invalid', bad);
    await assert.rejects(store.get(A, bad), (e: { code?: string }) => e.code === 'invalid', bad);
  }
  for (const bad of ['../etc', 'art_../..', 'a/b', '']) {
    await assert.rejects(store.list(bad), (e: { code?: string }) => e.code === 'invalid', bad);
  }
  assert.deepEqual(await readdir(root as string), [], 'nothing was created');
});

test('[fs] a record is never left pointing at missing bytes after a delete', async () => {
  const { store, root } = await adapters[1]![1]();
  await store.put(A, asset(1, 3), bytes(3));
  await store.delete(A, id(1));
  assert.deepEqual(await readdir(join(root as string, 'assets', A)), []);
});
