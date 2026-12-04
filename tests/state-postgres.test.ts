/**
 * The Postgres state store against a real database. Skipped unless ARTIFACTKIT_TEST_DATABASE_URL is
 * set, because the point is the SQL: `putIfRev` is a conditional UPDATE and a mocked `query` cannot
 * tell a race from a win.
 *
 *   docker run -d --name artifactkit-pg -e POSTGRES_PASSWORD=artifacts -p 55456:5432 postgres:16-alpine
 *   ARTIFACTKIT_TEST_DATABASE_URL=postgres://postgres:***@127.0.0.1:55456/postgres pnpm test
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createPostgresStateStore, STATE_SCHEMA_SQL } from '../src/adapters/postgres/state.ts';
import { createStateService } from '../src/application/state.ts';
import type { ArtifactId } from '../src/domain/artifact/artifact.ts';

const url = process.env.ARTIFACTKIT_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);

if (url) {
  const { Pool } = require('pg') as {
    Pool: new (options: { connectionString: string }) => {
      query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
      end(): Promise<void>;
    };
  };
  const pool = new Pool({ connectionString: url });
  // The store only needs `query`; pg's own types are stricter about `rowCount` than `PgLike` is.
  const state = createPostgresStateStore(pool as unknown as Parameters<typeof createPostgresStateStore>[0]);
  const service = createStateService({ state, clock: { now: () => new Date('2026-11-27T12:00:00.000Z') } });
  // One artifact id per test: `usage()` sums every key of an artifact, so sharing an id across tests
  // makes the byte assertions depend on execution order.
  let counter = 0;
  const ARTIFACT = () => `art_pg_state_${++counter}` as ArtifactId;

  describe('Postgres state store', () => {
    it('applies its schema twice', async () => {
      await pool.query(STATE_SCHEMA_SQL);
      await pool.query(STATE_SCHEMA_SQL);
      const result = await pool.query("select to_regclass('public.artifact_state') as table");
      assert.equal((result.rows[0] as { table: string }).table, 'artifact_state');
      await pool.query('truncate artifact_state');
    });

    it('round-trips a value with its rev', async () => {
      const ART = ARTIFACT();
      const scope = { kind: 'personal', principal: 'p1' } as const;
      const base = { artifactId: ART, scope, key: 'quiz', principal: 'p1', artifactShared: false };
      await service.write({ ...base, value: '{"q":1}' });
      const read = await service.read({ ...base, key: 'quiz' });
      assert.equal(read?.value, '{"q":1}');
      assert.equal(read?.rev, 1);
      assert.equal(read?.updatedAt, '2026-11-27T12:00:00.000Z');
    });

    it('lets exactly one of two racing conditional writes win', async () => {
      const ART = ARTIFACT();
      const scope = { kind: 'personal', principal: 'p1' } as const;
      const base = { artifactId: ART, scope, key: 'doc', principal: 'p1', artifactShared: false };
      await service.write({ ...base, value: 'v1' });

      const results = await Promise.allSettled([
        service.write({ ...base, value: 'A', expectRev: 1 }),
        service.write({ ...base, value: 'B', expectRev: 1 }),
      ]);
      const won = results.filter((r) => r.status === 'fulfilled');
      const lost = results.filter((r) => r.status === 'rejected');
      assert.equal(won.length, 1);
      assert.equal(lost.length, 1);
      assert.equal((lost[0] as PromiseRejectedResult).reason.code, 'conflict');
      assert.ok(['A', 'B'].includes((await service.read(base))!.value));
    });

    it('hands each concurrent last-write-wins writer the entry it committed', async () => {
      const ART = ARTIFACT();
      const scope = { kind: 'personal', principal: 'p1' } as const;
      const base = { artifactId: ART, scope, key: 'race', principal: 'p1', artifactShared: false };
      const values = ['a', 'b', 'c', 'd', 'e', 'f'];
      const results = await Promise.all(values.map((value) => service.write({ ...base, value })));
      assert.deepEqual(results.map((r) => r.value), values);
      assert.deepEqual(results.map((r) => r.rev).sort((x, y) => x - y), [1, 2, 3, 4, 5, 6]);
    });

    it('supports create-only with expectRev null', async () => {
      const ART = ARTIFACT();
      const scope = { kind: 'personal', principal: 'p1' } as const;
      const base = { artifactId: ART, scope, key: 'once', principal: 'p1', artifactShared: false, expectRev: null };
      await service.write({ ...base, value: 'first' });
      await assert.rejects(() => service.write({ ...base, value: 'second' }), (error: { code?: string }) => error.code === 'conflict');
    });

    it('lists by prefix and escapes LIKE wildcards in the prefix', async () => {
      const ART = ARTIFACT();
      const scope = { kind: 'personal', principal: 'p1' } as const;
      const base = { artifactId: ART, scope, principal: 'p1', artifactShared: false };
      for (const key of ['quiz:1', 'quiz:2', 'notes:1', 'a_b', 'axb']) await service.write({ ...base, key, value: 'x' });

      const listed = await service.list({ ...base, prefix: 'quiz:' });
      assert.deepEqual(listed.map((entry) => entry.key), ['quiz:1', 'quiz:2']);

      // '_' is a LIKE wildcard: unescaped, 'a_b' would also match 'axb'.
      const underscored = await service.list({ ...base, prefix: 'a_' });
      assert.deepEqual(underscored.map((entry) => entry.key), ['a_b']);
    });

    it('sums usage across scopes and deletes', async () => {
      const ART = ARTIFACT();
      const personal = { kind: 'personal', principal: 'p1' } as const;
      const base = { artifactId: ART, principal: 'p1', artifactShared: true };
      await service.write({ ...base, artifactId: ART, scope: personal, key: 'p', value: '12345' });
      await service.write({ ...base, artifactId: ART, scope: { kind: 'shared' }, key: 's', value: '123' });

      assert.equal(await state.usage(ART), 8);
      assert.equal(await service.remove({ artifactId: ART, scope: personal, key: 'p', principal: 'p1' }), true);
      assert.equal(await state.usage(ART), 3);
    });
  });
}
