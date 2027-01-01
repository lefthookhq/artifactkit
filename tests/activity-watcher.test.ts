/** The chrome's poll costs several store reads per tick, so it runs only while somebody can see the page. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createActivityWatcher } from '../src/browser/providers/activity.ts';
import { createDbProvider } from '../src/browser/providers/db.ts';

function page(hidden = false) {
  const listeners = new Set<() => void>();
  return {
    visibility: { hidden: () => hidden, onChange: (fn: () => void) => { listeners.add(fn); return () => void listeners.delete(fn); } },
    set(value: boolean) { hidden = value; for (const fn of [...listeners]) fn(); },
    listeners,
  };
}

test('a hidden page does not poll, and catches up from its cursor the moment it is visible', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const tab = page();
  const asked: number[] = [];
  let cursor = 0;
  const watcher = createActivityWatcher({ intervalMs: 1000, visibility: tab.visibility, fetchEvents: async (after) => { asked.push(after); return { events: [], cursor }; } });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  watcher.start();
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(asked.length, 1);

  tab.set(true);
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(asked.length, 1);

  cursor = 7;
  tab.set(false);
  await settle();
  assert.deepEqual(asked, [0, 0, 7]);
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(asked, [0, 0, 7, 7]);

  watcher.stop();
  assert.equal(tab.listeners.size, 0);
  tab.set(true);
  tab.set(false);
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(asked.length, 4, 'a stopped watcher stays stopped when the page comes back');
});

test('a page that opens hidden starts polling when it is first seen; starting twice adds one poll', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const tab = page(true);
  let polls = 0;
  const watcher = createActivityWatcher({ intervalMs: 1000, visibility: tab.visibility, fetchEvents: async (after) => { polls++; return { events: [], cursor: after }; } });
  watcher.start();
  watcher.start();
  t.mock.timers.tick(5000);
  assert.equal(polls, 0);
  tab.set(false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(polls, 1);
  t.mock.timers.tick(1000);
  assert.equal(polls, 2);
  watcher.stop();
});

test('a page sees its own document write without waiting for the next poll; a read or a failed write asks nothing', async () => {
  let polls = 0;
  const activity = createActivityWatcher({ fetchEvents: async (after) => { polls++; return { events: [], cursor: after }; } });
  const db = createDbProvider({ call: async (op) => { if (op === 'delete') throw new Error('refused'); return op; } }, activity);
  await db.call('get', { path: 'a/b' });
  await db.call('query', { path: 'a' });
  await assert.rejects(async () => db.call('delete', { path: 'a/b' }), /refused/);
  assert.equal(polls, 0);
  assert.equal(await db.call('set', { path: 'a/b', data: {} }), 'set');
  assert.equal(polls, 1);
});
