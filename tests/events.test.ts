/**
 * The event log: ordering, the cursor, and the long-poll.
 *
 * The properties worth pinning are the ones a subscriber depends on: seq is global and monotonic, a
 * cursor only ever moves forward, and `waitFor` returns the instant something exists rather than
 * sitting out its budget.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryEventLog } from '../src/adapters/memory/events.ts';
import { createPostgresEventLog, EVENTS_SCHEMA_SQL } from '../src/adapters/postgres/events.ts';
import { createFsEventLog } from '../src/adapters/fs/events.ts';
import { createEventService } from '../src/application/events.ts';
import { mintViewToken, publishArtifact, serveArtifact, shareArtifact, updateArtifact, type Deps } from '../src/application/artifacts.ts';
import { createArtifactHandler } from '../src/http/handler.ts';
import { collectingEvents } from '../src/adapters/runtime/node.ts';
import { clampLimit, parseCursor } from '../src/domain/events.ts';
import { memoryHarness, PAGE } from './helpers.ts';
import type { EventLog } from '../src/ports/index.ts';
import type { ArtifactEvent } from '../src/domain/artifact/artifact.ts';
import type { PgLike } from '../src/adapters/postgres/index.ts';

for (const prepare of [false, true]) {
  it(`Postgres event batches survive driver JSON encoding (prepare=${prepare})`, { skip: !process.env.ARTIFACTKIT_PG_URL }, async () => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(process.env.ARTIFACTKIT_PG_URL!, { max: 1, prepare, onnotice: () => {} });
    const schema = `ak_event_binding_${process.pid}_${Number(prepare)}`;
    try {
      await sql.unsafe('create schema ' + schema);
      await sql.begin(async tx => {
        await tx.unsafe('set local search_path to ' + schema);
        await tx.unsafe(EVENTS_SCHEMA_SQL);
        const pool: PgLike = {
          async query(text, values = []) {
            const rows = await tx.unsafe<Record<string, unknown>[]>(text, values as Parameters<typeof tx.unsafe>[1]);
            return { rows: Array.from(rows) };
          },
        };
        const log = createPostgresEventLog(pool);
        const incoming = [
          { artifactId: 'art_a', event: published('art_a'), at: clock.now().toISOString() },
          { artifactId: 'art_b', event: { ...updated('art_b', 2), by: 'Sean — "builder"' }, at: clock.now().toISOString() },
        ];
        assert.deepEqual(await log.append(incoming), [1, 2]);
        assert.deepEqual(await log.sinceAll(0, 10), incoming.map((record, i) => ({ ...record, seq: i + 1 })));
        assert.deepEqual(await log.since('art_b', 1, 10), [{ ...incoming[1], seq: 2 }]);
        assert.deepEqual(await log.sinceAll(2, 10), []);
        assert.deepEqual(await log.append([]), []);
        assert.equal((await log.sinceAll(0, 10)).length, 2);
      });
    } finally {
      try { await sql.unsafe('drop schema if exists ' + schema + ' cascade'); }
      finally { await sql.end(); }
    }
  });
}

const clock = { now: () => new Date('2026-11-27T12:00:00.000Z') };

const published = (id: string, version = 1): ArtifactEvent => ({ type: 'artifact.published', id, version, by: 'p1' }) as ArtifactEvent;
const updated = (id: string, version: number): ArtifactEvent => ({ type: 'artifact.updated', id, version, by: 'p1' }) as ArtifactEvent;

const stores: { name: string; make: () => Promise<{ log: EventLog; cleanup?: () => Promise<void> }> }[] = [
  { name: 'memory', make: async () => ({ log: createMemoryEventLog() }) },
  {
    name: 'filesystem',
    make: async () => {
      const root = await mkdtemp(join(tmpdir(), 'artifactkit-events-'));
      return { log: createFsEventLog(root), cleanup: () => rm(root, { recursive: true, force: true }) };
    },
  },
];

for (const store of stores) {
  describe(`event log (${store.name})`, () => {
    it('assigns a global, increasing seq and reads per artifact', async () => {
      const { log, cleanup } = await store.make();
      const [a1] = await log.append([{ artifactId: 'art_a', event: published('art_a'), at: clock.now().toISOString() }]);
      const [b1] = await log.append([{ artifactId: 'art_b', event: published('art_b'), at: clock.now().toISOString() }]);
      const [a2] = await log.append([{ artifactId: 'art_a', event: updated('art_a', 2), at: clock.now().toISOString() }]);

      assert.deepEqual([a1, b1, a2], [1, 2, 3]);
      const forA = await log.since('art_a', 0, 100);
      assert.deepEqual(forA.map((record) => record.seq), [1, 3]);
      assert.equal(forA[1]?.event.type, 'artifact.updated');

      // A cursor is a sequence number, not an offset: after 1, the next thing for art_a is 3.
      assert.deepEqual((await log.since('art_a', 1, 100)).map((record) => record.seq), [3]);
      assert.deepEqual(await log.since('art_missing', 0, 100), []);
      await cleanup?.();
    });

    it('pages with limit, and the cursor never goes backwards', async () => {
      const { log, cleanup } = await store.make();
      for (let version = 1; version <= 5; version += 1) {
        await log.append([{ artifactId: 'art_p', event: updated('art_p', version), at: clock.now().toISOString() }]);
      }
      const first = await log.since('art_p', 0, 2);
      assert.deepEqual(first.map((record) => record.seq), [1, 2]);
      const second = await log.since('art_p', first.at(-1)!.seq, 2);
      assert.deepEqual(second.map((record) => record.seq), [3, 4]);
      await cleanup?.();
    });

    it('appends nothing and reads nothing when there is nothing', async () => {
      const { log, cleanup } = await store.make();
      assert.deepEqual(await log.append([]), []);
      assert.deepEqual(await log.since('art_none', 0, 10), []);
      await cleanup?.();
    });
  });
}

it('filesystem instances sharing a root expose concurrent batches in cursor order', async t => {
  const root = await mkdtemp(join(tmpdir(), 'artifactkit-event-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const alias = join(root, 'alias');
  await symlink(root, alias);
  const logs = [createFsEventLog(root), createFsEventLog(alias)];
  const reader = logs[0]!;
  const writes = Array.from({ length: 16 }, (_, i) => logs[i % 2]!.append(['art_a', 'art_b', 'art_a'].map(id => ({
    artifactId: id, event: updated(id, i + 1), at: clock.now().toISOString(),
  }))));
  let after = 0;
  const observed: number[] = [];
  const read = async () => {
    const page = await reader.sinceAll!(after, 5);
    observed.push(...page.map(r => r.seq));
    after = page.at(-1)?.seq ?? after;
    return page.length;
  };
  await Promise.all([Promise.all(writes), read()]);
  while (await read()) { /* drain the remaining pages */ }
  assert.deepEqual(observed, Array.from({ length: 48 }, (_, i) => i + 1));
  const forA = (await reader.since('art_a', 0, 50)).map(row => row.seq);
  assert.equal(forA.length, 32);
  assert.deepEqual(forA, forA.toSorted((a, b) => a - b));

  // A corrupt counter must fail closed rather than reissue seq 1.
  await writeFile(join(root, 'events', '.seq'), '', 'utf8');
  await assert.rejects(reader.append([{ artifactId: 'art_a', event: updated('art_a', 17), at: clock.now().toISOString() }]), /counter/);
});

it('Postgres readers cannot advance past an uncommitted lower sequence', { skip: !process.env.ARTIFACTKIT_PG_URL }, async () => {
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: process.env.ARTIFACTKIT_PG_URL, max: 3 });
  const [writer, later, observer] = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
  const schema = 'ak_event_order_' + process.pid;
  try {
    await observer.query('create schema ' + schema);
    await Promise.all([writer, later, observer].map(c => c.query('set search_path to ' + schema)));
    await observer.query(EVENTS_SCHEMA_SQL);
    const record = (version: number) => ({ artifactId: 'art_a', event: updated('art_a', version), at: clock.now().toISOString() });
    const first = createPostgresEventLog(writer);
    const next = createPostgresEventLog(later);
    const reader = createPostgresEventLog(observer);
    const pid = (await later.query('select pg_backend_pid() as pid')).rows[0].pid;
    await writer.query('begin');
    assert.deepEqual(await first.append([record(1)]), [1]);
    const second = next.append([record(2), record(3)]);
    try {
      for (let n = 0; ; n++) {
        if ((await observer.query('select cardinality(pg_blocking_pids($1)) as n', [pid])).rows[0].n) break;
        assert.ok(n < 100, 'Later writer must wait for the earlier commit');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.deepEqual(await reader.since('art_a', 0, 10), []);
    } finally {
      await writer.query('commit');
      await second;
    }
    assert.deepEqual((await reader.since('art_a', 0, 10)).map(r => r.seq), [1, 2, 3]);
  } finally {
    await writer.query('rollback');
    try { await observer.query('drop schema ' + schema + ' cascade'); }
    finally {
      for (const c of [writer, later, observer]) c.release(true);
      await pool.end();
    }
  }
});

describe('event service', () => {
  it('records through the sink and downstream telemetry sees the same event', async () => {
    const log = createMemoryEventLog();
    const downstream = collectingEvents();
    const service = createEventService({ log, clock, downstream });

    await service.publish([published('art_x')]);
    assert.equal((await service.since({ artifactId: 'art_x', after: 0 })).events.length, 1);
    assert.deepEqual(downstream.seen.map((event) => event.type), ['artifact.published']);
  });

  it('keeps the record and still resolves when the downstream sink throws', async () => {
    const errors: unknown[] = [];
    const log = createMemoryEventLog();
    const service = createEventService({
      log,
      clock,
      downstream: {
        publish: async () => {
          throw new Error('telemetry is down');
        },
      },
      onDownstreamError: (error) => errors.push(error),
    });

    // Telemetry is a side channel: a publish that recorded the event succeeded, and a dashboard
    // having a bad afternoon must not fail somebody's artifact update.
    await service.publish([published('art_y')]);
    assert.equal((await log.since('art_y', 0, 10)).length, 1);
    assert.equal(errors.length, 1);
  });

  it('returns immediately when events already exist, and after its budget when none arrive', async () => {
    const log = createMemoryEventLog();
    const service = createEventService({ log, clock, pollMs: 5 });
    await service.publish([published('art_w')]);

    const started = Date.now();
    const immediate = await service.waitFor({ artifactId: 'art_w', after: 0, timeoutMs: 500 });
    assert.equal(immediate.events.length, 1);
    assert.ok(Date.now() - started < 200, 'should not sleep when the answer is already there');

    const empty = await service.waitFor({ artifactId: 'art_w', after: immediate.cursor, timeoutMs: 40 });
    assert.deepEqual(empty.events, []);
    assert.equal(empty.cursor, immediate.cursor);
  });

  it('picks up a write that lands while it is waiting', async () => {
    const log = createMemoryEventLog();
    const service = createEventService({ log, clock, pollMs: 5 });

    const waiting = service.waitFor({ artifactId: 'art_late', after: 0, timeoutMs: 2000 });
    setTimeout(() => void service.publish([published('art_late')]), 24);

    const result = await waiting;
    assert.equal(result.events.length, 1);
    assert.equal(result.cursor, 1);
  });

  it('treats a malformed cursor as the beginning rather than guessing', () => {
    assert.equal(parseCursor('abc'), 0);
    assert.equal(parseCursor('-1'), 0);
    assert.equal(parseCursor(undefined), 0);
    assert.equal(parseCursor('7'), 7);
    assert.equal(clampLimit('0'), 100);
    assert.equal(clampLimit('99999'), 500);
  });
});

const NOW = 1_000_000;

describe('view events', () => {
  const viewsOf = (seen: { type: string }[]) =>
    seen.filter((event) => event.type === 'artifact.viewed') as unknown as {
      id: string;
      version: number;
      channel: string;
    }[];

  async function served() {
    const harness = await memoryHarness();
    const { meta } = await publishArtifact(harness.deps, { title: 'T', html: PAGE, owner: 'sean' });
    const handler = createArtifactHandler({
      deps: harness.deps,
      artifactsHost: '',
      frameAncestors: [],
      nowSeconds: () => NOW,
    });
    return { ...harness, id: meta.id, handler, views: () => viewsOf(harness.events.seen) };
  }

  it('emits exactly one view per share-link GET, with the channel and served version', async () => {
    const { deps, id, handler, views } = await served();
    const { token } = await shareArtifact(deps, { id, by: 'sean' });

    const response = await handler(new Request(`https://artifacts.test/s/${token}`));
    assert.equal(response.status, 200);
    assert.deepEqual(views(), [{ type: 'artifact.viewed', id, version: 1, channel: 'share' }]);

    // A second request is a second view: one per served page, not one per artifact.
    await handler(new Request(`https://artifacts.test/s/${token}`));
    assert.equal(views().length, 2);
  });

  it('names the version actually rendered on a staff view', async () => {
    const { deps, id, handler, views } = await served();
    await updateArtifact(deps, { id, by: 'sean', expectedVersion: 1, html: `${PAGE}\n<!-- v2 -->` });
    const token = await mintViewToken(deps, { id, exp: NOW + 300 });

    await handler(new Request(`https://artifacts.test/v/${id}?t=${encodeURIComponent(token)}&v=2`));
    assert.deepEqual(views(), [{ type: 'artifact.viewed', id, version: 2, channel: 'staff' }]);
  });

  it('does not count HEAD, an unserved link, or an explicitly unrecorded serve', async () => {
    const { deps, id, handler, views } = await served();
    const { token } = await shareArtifact(deps, { id, by: 'sean' });
    const staff = await mintViewToken(deps, { id, exp: NOW + 300 });

    const head = await handler(new Request(`https://artifacts.test/v/${id}?t=${encodeURIComponent(staff)}`, { method: 'HEAD' }));
    assert.equal(head.status, 200);
    const headShare = await handler(new Request(`https://artifacts.test/s/${token}`, { method: 'HEAD' }));
    assert.equal(headShare.status, 200);
    // Nothing was served, so nothing was viewed.
    assert.deepEqual(views(), []);

    // A revoked link is a 404, and a 404 is not a view either.
    assert.equal((await handler(new Request('https://artifacts.test/s/nope'))).status, 404);
    assert.deepEqual(views(), []);

    // The hook the handler uses for HEAD is also what a conditional 304 path must pass.
    await serveArtifactRecorded(deps, id, false);
    assert.deepEqual(views(), []);
  });
});

/** Serve a staff page directly, with the record flag a 304 path would set. */
async function serveArtifactRecorded(deps: Deps, id: string, recordView: boolean): Promise<void> {
  const token = await mintViewToken(deps, { id, exp: NOW + 300 });
  const served = await serveArtifact(deps, { kind: 'view', id, token }, { frameAncestors: [], nowSeconds: NOW, viewTokenTtl: 0, recordView });
  assert.ok(served.html.length > 0);
}

const url = process.env.ARTIFACTKIT_TEST_DATABASE_URL;
if (url) {
  const require = createRequire(import.meta.url);
  const { Pool } = require('pg') as {
    Pool: new (options: { connectionString: string }) => {
      query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
      end(): Promise<void>;
    };
  };
  const { createPostgresEventLog, EVENTS_SCHEMA_SQL } = await import('../src/adapters/postgres/events.ts');
  const pool = new Pool({ connectionString: url });
  const log = createPostgresEventLog(pool as unknown as Parameters<typeof createPostgresEventLog>[0]);

  describe('event log (postgres)', () => {
    it('applies its schema twice and orders by the serial', async () => {
      await pool.query(EVENTS_SCHEMA_SQL);
      await pool.query(EVENTS_SCHEMA_SQL);
      await pool.query('truncate artifact_events');

      const a = await log.append([{ artifactId: 'art_pg_a', event: published('art_pg_a'), at: '2026-11-27T12:00:00.000Z' }]);
      const b = await log.append([{ artifactId: 'art_pg_b', event: published('art_pg_b'), at: '2026-11-27T12:00:01.000Z' }]);
      assert.ok(b[0]! > a[0]!);

      const readA = await log.since('art_pg_a', 0, 10);
      assert.deepEqual(readA.map((record) => record.seq), a);
      assert.equal(readA[0]?.event.type, 'artifact.published');
      assert.equal(readA[0]?.at, '2026-11-27T12:00:00.000Z');
    });

    it('gives concurrent appends distinct sequence numbers', async () => {
      await pool.query('truncate artifact_events');
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          log.append([{ artifactId: 'art_pg_race', event: updated('art_pg_race', index + 1), at: '2026-11-27T12:00:00.000Z' }]),
        ),
      );
      const seqs = results.flat();
      assert.equal(new Set(seqs).size, 10);
      assert.equal((await log.since('art_pg_race', 0, 100)).length, 10);
    });
  });
}
