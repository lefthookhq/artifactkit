/**
 * The chrome's `db` provider: a watch re-reads when the activity cursor says its data changed, and
 * also when the artifact itself was republished, because a new version can change who may read what.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDbProvider } from '../src/browser/providers/db.ts';
import { ActivityPollError, createActivityWatcher, type ActivityRecord, type ActivityWatcher } from '../src/browser/providers/activity.ts';
import type { SubscriptionSink } from '../src/browser/host.ts';

function harness() {
  const listeners = new Set<(r: ActivityRecord) => void>();
  const activity = {
    on: (l: (r: ActivityRecord) => void) => { listeners.add(l); return () => listeners.delete(l); },
    state: () => ({ status: 'ok' as const }),
    tick: async () => undefined,
    start: () => undefined,
    stop: () => undefined,
  } satisfies ActivityWatcher;
  let reads = 0;
  let value: unknown = { n: 1 };
  const provider = createDbProvider({ call: async () => { reads++; return value; } }, activity);
  const snapshots: unknown[] = [];
  const sink: SubscriptionSink = { data: (v) => snapshots.push(v), error: () => undefined, end: () => undefined };
  const emit = (type: string, extra: Partial<ActivityRecord['event']> = {}) => { for (const l of [...listeners]) l({ seq: 1, event: { type, ...extra } }); };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  return { provider, sink, snapshots, emit, settle, reads: () => reads, set: (v: unknown) => { value = v; } };
}

describe('db provider watches', () => {
  it('a change under the watched path re-reads; a change elsewhere does not', async () => {
    const h = harness();
    const stop = await h.provider.subscribe!('watchDoc', { path: 'notes/a' }, h.sink);
    await h.settle();
    assert.equal(h.reads(), 1);
    h.emit('artifact.data.changed', { path: 'notes/b' });
    await h.settle();
    assert.equal(h.reads(), 1);
    h.emit('artifact.data.changed', { path: 'notes/a' });
    await h.settle();
    assert.equal(h.reads(), 2);
    stop();
  });

  it('a republish re-reads every watch, since new rules can hide or reveal a path with no data event of its own', async () => {
    for (const type of ['artifact.updated', 'artifact.published']) {
      const h = harness();
      const stop = await h.provider.subscribe!('watchDoc', { path: 'notes/a' }, h.sink);
      const stopQuery = await h.provider.subscribe!('watchQuery', { path: 'notes', query: {} }, h.sink);
      await h.settle();
      assert.equal(h.reads(), 2);
      h.set(null);
      h.emit(type, { version: 2 });
      await h.settle();
      assert.equal(h.reads(), 4, `${type} refreshed both watches`);
      assert.equal(h.snapshots[h.snapshots.length - 1], null);
      stop();
      stopQuery();
    }
  });
});


it('ends the snapshot once on revocation and drops a read already in flight', async () => {
  let finishRead!: (doc: unknown) => void;
  const read = new Promise(resolve => { finishRead = resolve; });
  const activity = createActivityWatcher({
    fetchEvents: async () => { throw new ActivityPollError(403, 'forbidden', 'Access withdrawn'); },
  });
  const provider = createDbProvider({ call: () => read }, activity);
  const delivered: unknown[] = [];
  const stop = await provider.subscribe!('watchDoc', { path: 'notes/a' }, {
    data: doc => delivered.push(doc), error: error => delivered.push(error.code), end: () => {},
  });
  await activity.tick();
  finishRead({ data: 'stale response' });
  await read;
  await activity.tick();
  assert.deepEqual(delivered, ['revoked']);
  stop();
});
