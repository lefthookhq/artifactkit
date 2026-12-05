/**
 * The conformance suite for `UploadTicketLedger`: every ledger runs exactly these tests.
 * memory and the Supabase-shaped adapter (PGlite) always run; the Postgres adapter runs on PGlite too, and
 * against a real Postgres when ARTIFACTKIT_TEST_DATABASE_URL is set (the race test is only meaningful there).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createMemoryTicketLedger } from '../src/adapters/memory/tickets.ts';
import { createPostgresAdapter, type PgLike } from '../src/adapters/postgres/index.ts';
import { createSupabaseAdapter } from '../src/adapters/supabase/index.ts';
import type { UploadTicketLedger, UploadTicketRecord } from '../src/ports/index.ts';
import { supabaseDb } from './helpers.ts';

let counter = 0;
const rec = (over: Partial<UploadTicketRecord> = {}): UploadTicketRecord => ({
  id: `ticket-${Date.now()}-${++counter}`,
  scope: 'new',
  operation: 'publish',
  owner: 'sean',
  expiresAt: Math.floor(Date.now() / 1000) + 300,
  maxBytes: 524288,
  params: { title: 'Queue', normalize: true, capabilities: { db: {} } },
  ...over,
});
const now = () => Math.floor(Date.now() / 1000);

const adapters: [string, () => Promise<UploadTicketLedger>][] = [
  ['memory', async () => createMemoryTicketLedger()],
  ['supabase (PGlite)', async () => createSupabaseAdapter((await supabaseDb()).client).tickets],
  [
    'postgres (PGlite)',
    async () => {
      const { PGlite } = await import('@electric-sql/pglite');
      const db = new PGlite();
      await db.exec(createPostgresAdapter({ query: async () => ({ rows: [] }) }).schema);
      const pool: PgLike = { query: async (text, values) => { const r = await db.query(text, values as unknown[]); return { rows: r.rows as Record<string, unknown>[], rowCount: r.affectedRows ?? r.rows.length }; } };
      return createPostgresAdapter(pool).tickets;
    },
  ],
];

const url = process.env.ARTIFACTKIT_TEST_DATABASE_URL;
if (url) {
  adapters.push([
    'postgres (real)',
    async () => {
      const require = createRequire(import.meta.url);
      const { Pool } = require('pg') as { Pool: new (o: { connectionString: string }) => PgLike };
      const pool = new Pool({ connectionString: url });
      const adapter = createPostgresAdapter(pool);
      await pool.query(adapter.schema);
      return adapter.tickets;
    },
  ]);
}

for (const [name, make] of adapters) {
  test(`[${name}] put then take returns the record exactly, once`, async () => {
    const ledger = await make();
    const r = rec({ scope: 'art_aaaaaaaaaaaaaaaa', operation: 'update', params: { expectedVersion: 3, nested: { a: [1, 2] } } });
    await ledger.put(r);
    assert.deepEqual(await ledger.take(r.id, now()), r);
    assert.equal(await ledger.take(r.id, now()), null, 'a replay finds nothing');
  });

  test(`[${name}] an unknown id is null`, async () => {
    assert.equal(await (await make()).take('nope', now()), null);
  });

  test(`[${name}] an expired ticket is null, and is gone`, async () => {
    const ledger = await make();
    const r = rec({ expiresAt: now() - 5 });
    await ledger.put(r);
    assert.equal(await ledger.take(r.id, now()), null);
    assert.equal(await ledger.take(r.id, now() - 100), null, 'taking spent it even though it was expired');
  });

  test(`[${name}] expiry is inclusive: a ticket expiring this second still works`, async () => {
    const ledger = await make();
    const t = now();
    const r = rec({ expiresAt: t });
    await ledger.put(r);
    assert.deepEqual(await ledger.take(r.id, t), r);
  });

  test(`[${name}] concurrent redemption: exactly one wins`, async () => {
    const ledger = await make();
    const r = rec();
    await ledger.put(r);
    const results = await Promise.all(Array.from({ length: 12 }, () => ledger.take(r.id, now())));
    assert.equal(results.filter((x) => x !== null).length, 1);
  });

  test(`[${name}] tickets are independent: taking one leaves another`, async () => {
    const ledger = await make();
    const a = rec();
    const b = rec();
    await ledger.put(a);
    await ledger.put(b);
    assert.deepEqual(await ledger.take(a.id, now()), a);
    assert.deepEqual(await ledger.take(b.id, now()), b);
  });
}

test('the shared ledgers declare atomic take', async () => {
  for (const [, make] of adapters) assert.equal((await make()).capabilities.atomicTake, true);
});

test('supabase: put sweeps expired rows (no cron), and the quota guard is in the function', async () => {
  const { client, db } = await supabaseDb();
  const ledger = createSupabaseAdapter(client).tickets;
  await ledger.put(rec({ expiresAt: now() - 60 }));
  await ledger.put(rec({ expiresAt: now() - 30 }));
  const before = await db.query<{ n: number }>('select count(*)::int as n from artifactkit.artifact_upload_ticket');
  assert.equal(before.rows[0]!.n, 1, 'the second put swept the first, expired row');
  await ledger.put(rec());
  const after = await db.query<{ n: number }>('select count(*)::int as n from artifactkit.artifact_upload_ticket');
  assert.equal(after.rows[0]!.n, 1, 'and the next put swept the remaining expired row, leaving only the live one');
});

test('supabase: only service_role can reach the ticket table or its RPC; RLS is on', async () => {
  const { asRole, db } = await supabaseDb();
  for (const role of ['anon', 'authenticated']) {
    const { error } = await asRole(role).rpc('artifactkit_upload_ticket', { p_op: 'take', p_id: 'x', p_now: 1 });
    assert.ok(error, `${role} cannot call the RPC`);
  }
  const rls = await db.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where oid = 'artifactkit.artifact_upload_ticket'::regclass");
  assert.equal(rls.rows[0]!.relrowsecurity, true);
});

test('supabase: a project without the migration says which SQL to run', async () => {
  const ledger = createSupabaseAdapter({ rpc: async () => ({ data: null, error: { message: 'not found', code: 'PGRST202' } }) }).tickets;
  await assert.rejects(ledger.take('x', now()), /SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL/);
});

const FILL = (table: string) =>
  `insert into ${table} (id, scope, operation, owner, expires_at, max_bytes, params)
   select 'fill-' || g, 'new', 'publish', 'sean', extract(epoch from now())::bigint + 600, 524288, '{}'::jsonb from generate_series(1, 9999) g`;

test('supabase: two racing mints at 9,999 outstanding admit exactly one', async () => {
  const { client, db } = await supabaseDb();
  await db.exec(FILL('artifactkit.artifact_upload_ticket'));
  const ledger = createSupabaseAdapter(client).tickets;
  const settled = await Promise.allSettled([ledger.put(rec()), ledger.put(rec())]);
  assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 1);
  assert.match(String((settled.find((s) => s.status === 'rejected') as PromiseRejectedResult).reason), /Too many outstanding/);
  const n = await db.query<{ n: number }>('select count(*)::int as n from artifactkit.artifact_upload_ticket');
  assert.equal(n.rows[0]!.n, 10000);
});

if (url) {
  test('postgres (real): racing mints at the quota edge admit exactly one', async () => {
    const require = createRequire(import.meta.url);
    const { Pool } = require('pg') as { Pool: new (o: { connectionString: string; max?: number }) => PgLike & { end(): Promise<void> } };
    const pool = new Pool({ connectionString: url, max: 8 });
    const adapter = createPostgresAdapter(pool);
    await pool.query(adapter.schema);
    await pool.query('truncate artifact_upload_ticket');
    await pool.query(FILL('artifact_upload_ticket'));
    const settled = await Promise.allSettled(Array.from({ length: 6 }, () => adapter.tickets.put(rec())));
    assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 1);
    const n = await pool.query('select count(*)::int as n from artifact_upload_ticket');
    assert.equal((n.rows[0] as { n: number }).n, 10000);
    await pool.query('truncate artifact_upload_ticket');
    await pool.end();
  });
}
