/**
 * Artifact state: the domain caps, the use cases, and the in-memory adapter.
 *
 * The interesting cases are the ones a naive implementation gets wrong: a rewrite must not count its
 * own bytes twice against the artifact budget, a lost CAS must be a `conflict` carrying the current
 * rev, and `shared` must be unreachable while the artifact has no share link.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STATE_LIMITS,
  assertKey,
  assertQuota,
  assertScopeAccess,
  assertValue,
  scopeId,
} from '../src/domain/state/state.ts';
import { createStateService } from '../src/application/state.ts';
import { createMemoryStateStore } from '../src/adapters/memory/state.ts';
import { collectingEvents } from '../src/adapters/runtime/node.ts';
import type { EventSink } from '../src/ports/index.ts';
import type { ArtifactId } from '../src/domain/artifact/artifact.ts';

const ARTIFACT = 'art_state_test' as ArtifactId;
const clock = { now: () => new Date('2026-11-27T12:00:00.000Z') };

function harness(overrides: { limits?: typeof DEFAULT_STATE_LIMITS; events?: EventSink } = {}) {
  const state = createMemoryStateStore();
  const service = createStateService({
    state,
    clock,
    ...(overrides.limits ? { limits: overrides.limits } : {}),
    ...(overrides.events ? { events: overrides.events } : {}),
  });
  return { state, service };
}

describe('state domain', () => {
  it('accepts the keys a page actually uses and refuses the ones that break routing', () => {
    for (const key of ['quiz:state', 'notes_v1', 'a', 'user.1.theme', 'x-1']) {
      assert.equal(assertKey(key), key);
    }
    for (const key of ['', ' leading', 'a/b', 'a b', 'a?b', ':start']) {
      assert.throws(() => assertKey(key), /state key/);
    }
    assert.throws(() => assertKey('a'.repeat(DEFAULT_STATE_LIMITS.maxKeyLength + 1)), /at most/);
  });

  it('measures bytes, not characters', () => {
    // 'é' is two bytes in UTF-8; a character count would let a page store twice its budget.
    assert.deepEqual(assertValue('é'), { value: 'é', bytes: 2 });
    assert.deepEqual(assertValue('abc'), { value: 'abc', bytes: 3 });
  });

  it('refuses a non-string value rather than coercing it', () => {
    assert.throws(() => assertValue({ a: 1 }), /must be a string/);
  });

  it('enforces the value cap', () => {
    assert.throws(() => assertValue('x'.repeat(DEFAULT_STATE_LIMITS.maxValueBytes + 1)), /at most/);
  });

  it('enforces the artifact cap', () => {
    assert.doesNotThrow(() => assertQuota(0, DEFAULT_STATE_LIMITS.maxArtifactBytes));
    assert.throws(() => assertQuota(1, DEFAULT_STATE_LIMITS.maxArtifactBytes), /at most/);
  });

  it('keeps a personal scope personal, and shared state to shared artifacts', () => {
    assert.doesNotThrow(() => assertScopeAccess({ kind: 'personal', principal: 'p1' }, 'p1', false));
    assert.throws(() => assertScopeAccess({ kind: 'personal', principal: 'p1' }, 'p2', true), /belongs to one person/);
    assert.throws(() => assertScopeAccess({ kind: 'shared' }, 'p1', false), /not shared/);
    assert.doesNotThrow(() => assertScopeAccess({ kind: 'shared' }, 'p1', true));
  });

  it('namespaces the scopes so the same key can hold two values', () => {
    assert.equal(scopeId({ kind: 'shared' }), 'shared');
    assert.equal(scopeId({ kind: 'personal', principal: 'p1' }), 'personal:p1');
  });
});

describe('state use cases', () => {
  it('writes, reads back, and bumps rev on every write', async () => {
    const { service } = harness();
    const scope = { kind: 'personal', principal: 'p1' } as const;

    const first = await service.write({ artifactId: ARTIFACT, scope, key: 'quiz', value: '{"q":1}', principal: 'p1', artifactShared: false });
    assert.equal(first.rev, 1);
    const second = await service.write({ artifactId: ARTIFACT, scope, key: 'quiz', value: '{"q":2}', principal: 'p1', artifactShared: false });
    assert.equal(second.rev, 2);

    const read = await service.read({ artifactId: ARTIFACT, scope, key: 'quiz', principal: 'p1', artifactShared: false });
    assert.equal(read?.value, '{"q":2}');
    assert.equal(read?.rev, 2);
    assert.equal(read?.updatedAt, '2026-11-27T12:00:00.000Z');
  });

  it('separates personal and shared values for the same key', async () => {
    const { service } = harness();
    await service.write({ artifactId: ARTIFACT, scope: { kind: 'shared' }, key: 'k', value: 'shared', principal: 'p1', artifactShared: true });
    await service.write({ artifactId: ARTIFACT, scope: { kind: 'personal', principal: 'p1' }, key: 'k', value: 'mine', principal: 'p1', artifactShared: true });

    const shared = await service.read({ artifactId: ARTIFACT, scope: { kind: 'shared' }, key: 'k', principal: 'p2', artifactShared: true });
    const mine = await service.read({ artifactId: ARTIFACT, scope: { kind: 'personal', principal: 'p1' }, key: 'k', principal: 'p1', artifactShared: true });
    assert.equal(shared?.value, 'shared');
    assert.equal(mine?.value, 'mine');
  });

  it('loses exactly one of two conditional writes, and says which rev won', async () => {
    const { service } = harness();
    const scope = { kind: 'personal', principal: 'p1' } as const;
    const base = { artifactId: ARTIFACT, scope, key: 'doc', principal: 'p1', artifactShared: false };

    await service.write({ ...base, value: 'v1' });
    const a = await service.write({ ...base, value: 'from tab A', expectRev: 1 });
    assert.equal(a.rev, 2);

    await assert.rejects(
      () => service.write({ ...base, value: 'from tab B', expectRev: 1 }),
      (error: { code?: string; detail?: { currentRev?: number } }) => error.code === 'conflict' && error.detail?.currentRev === 2,
    );
  });

  it('supports create-only with expectRev: null', async () => {
    const { service } = harness();
    const scope = { kind: 'personal', principal: 'p1' } as const;
    await service.write({ artifactId: ARTIFACT, scope, key: 'once', value: 'first', principal: 'p1', artifactShared: false, expectRev: null });
    await assert.rejects(
      () => service.write({ artifactId: ARTIFACT, scope, key: 'once', value: 'second', principal: 'p1', artifactShared: false, expectRev: null }),
      (error: { code?: string }) => error.code === 'conflict',
    );
  });

  it('does not count a rewrite against the budget twice', async () => {
    const limits = { ...DEFAULT_STATE_LIMITS, maxArtifactBytes: 10 };
    const { service, state } = harness({ limits });
    const scope = { kind: 'personal', principal: 'p1' } as const;

    await service.write({ artifactId: ARTIFACT, scope, key: 'k', value: '12345', principal: 'p1', artifactShared: false });
    assert.equal(await state.usage(ARTIFACT), 5);

    // Same key, bigger by exactly the remaining budget: allowed, because the old 5 bytes are replaced.
    await service.write({ artifactId: ARTIFACT, scope, key: 'k', value: '1234567890', principal: 'p1', artifactShared: false });
    assert.equal(await state.usage(ARTIFACT), 10);

    // One more byte anywhere is over the top.
    await assert.rejects(
      () => service.write({ artifactId: ARTIFACT, scope, key: 'other', value: 'x', principal: 'p1', artifactShared: false }),
      /at most 10 bytes/,
    );
  });

  it('publishes the change without the value in it', async () => {
    const events = collectingEvents();
    const { service } = harness({ events });
    await service.write({
      artifactId: ARTIFACT,
      scope: { kind: 'personal', principal: 'p1' },
      key: 'secret-ish',
      value: 'do not ship this',
      principal: 'p1',
      artifactShared: false,
    });
    const published = JSON.stringify(events.seen);
    assert.match(published, /artifact\.state\.changed/);
    assert.doesNotMatch(published, /do not ship this/);
  });

  it('lists by prefix and deletes', async () => {
    const { service } = harness();
    const scope = { kind: 'personal', principal: 'p1' } as const;
    for (const key of ['quiz:1', 'quiz:2', 'notes:1']) {
      await service.write({ artifactId: ARTIFACT, scope, key, value: 'x', principal: 'p1', artifactShared: false });
    }
    const listed = await service.list({ artifactId: ARTIFACT, scope, prefix: 'quiz:', principal: 'p1', artifactShared: false });
    assert.deepEqual(listed.map((entry) => entry.key), ['quiz:1', 'quiz:2']);

    assert.equal(await service.remove({ artifactId: ARTIFACT, scope, key: 'quiz:1', principal: 'p1' }), true);
    assert.equal(await service.remove({ artifactId: ARTIFACT, scope, key: 'quiz:1', principal: 'p1' }), false);
  });

  it('refuses shared state on an unshared artifact, and a personal scope that is not the caller’s', async () => {
    const { service } = harness();
    await assert.rejects(
      () => service.write({ artifactId: ARTIFACT, scope: { kind: 'shared' }, key: 'k', value: 'x', principal: 'p1', artifactShared: false }),
      /not shared/,
    );
    await assert.rejects(
      () =>
        service.read({
          artifactId: ARTIFACT,
          scope: { kind: 'personal', principal: 'someone-else' },
          key: 'k',
          principal: 'p1',
          artifactShared: true,
        }),
      /belongs to one person/,
    );
  });
});

describe('the same scenario on every store', () => {
  // The adapters differ in what they promise (see docs/state.md); this pins the part they share, so a
  // new adapter cannot quietly disagree about rev, scoping or delete semantics.
  const stores: { name: string; make: () => Promise<{ store: ReturnType<typeof createMemoryStateStore>; cleanup?: () => Promise<void> }> }[] = [
    { name: 'memory', make: async () => ({ store: createMemoryStateStore() }) },
    {
      name: 'filesystem',
      make: async () => {
        const { mkdtemp, rm } = await import('node:fs/promises');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const { createFsStateStore } = await import('../src/adapters/fs/state.ts');
        const root = await mkdtemp(join(tmpdir(), 'artifactkit-state-'));
        return { store: createFsStateStore(root) as unknown as ReturnType<typeof createMemoryStateStore>, cleanup: () => rm(root, { recursive: true, force: true }) };
      },
    },
  ];

  for (const adapter of stores) {
    it(`${adapter.name}: concurrent writers each get back the entry they committed`, async () => {
      const { store, cleanup } = await adapter.make();
      const service = createStateService({ state: store, clock });
      const base = { artifactId: ARTIFACT, scope: { kind: 'shared' } as const, key: 'race', principal: 'p1', artifactShared: true };

      const writers = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
      const results = await Promise.all(writers.map((value) => service.write({ ...base, value })));

      // Each caller must see its own value and a revision no other writer was handed; otherwise a
      // client could treat someone else's revision as the one it just wrote and overwrite an update it never saw.
      assert.deepEqual(results.map((r) => r.value), writers);
      assert.deepEqual(results.map((r) => r.rev).sort((a, b) => a - b), writers.map((_, i) => i + 1));
      assert.equal((await service.read(base))?.rev, writers.length);

      await cleanup?.();
    });

    it(`${adapter.name}: bumps rev, separates scopes, lists by prefix, deletes`, async () => {
      const { store, cleanup } = await adapter.make();
      const service = createStateService({ state: store, clock });
      const personal = { kind: 'personal', principal: 'p1' } as const;
      const base = { artifactId: ARTIFACT, principal: 'p1', artifactShared: true };

      const first = await service.write({ ...base, scope: personal, key: 'quiz:1', value: 'a' });
      const second = await service.write({ ...base, scope: personal, key: 'quiz:1', value: 'b' });
      assert.deepEqual([first.rev, second.rev], [1, 2]);

      await service.write({ ...base, scope: { kind: 'shared' }, key: 'quiz:1', value: 's' });
      assert.equal((await service.read({ ...base, scope: personal, key: 'quiz:1' }))?.value, 'b');
      assert.equal((await service.read({ ...base, scope: { kind: 'shared' }, key: 'quiz:1' }))?.value, 's');

      await service.write({ ...base, scope: personal, key: 'notes:1', value: 'n' });
      assert.deepEqual((await service.list({ ...base, scope: personal, prefix: 'quiz:' })).map((e) => e.key), ['quiz:1']);

      assert.equal(await service.remove({ artifactId: ARTIFACT, scope: personal, key: 'notes:1', principal: 'p1' }), true);
      assert.equal(await service.remove({ artifactId: ARTIFACT, scope: personal, key: 'notes:1', principal: 'p1' }), false);
      assert.equal(await store.usage(ARTIFACT), 1 + 1);

      await cleanup?.();
    });
  }
});
