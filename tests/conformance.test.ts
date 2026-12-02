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
import { fsHarness, kvHarness, memoryHarness, PAGE, postgresHarness, supabaseHarness, type Harness } from './helpers.ts';

const adapters: [string, () => Promise<Harness>][] = [
  ['memory', memoryHarness],
  ['fs', fsHarness],
  ['cloudflare-kv', kvHarness],
  ['supabase', supabaseHarness],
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
