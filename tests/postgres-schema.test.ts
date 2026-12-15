/**
 * The `schema` option of the Postgres adapter: every object lives in a schema of the host's choosing, so
 * the adapter can share a database with tables that already use its names.
 *
 * The full adapter conformance suites run under a schema too (see conformance.test.ts and friends). What
 * is tested here is what only this option can get wrong: a pre-existing table of the same name left
 * untouched, nothing created outside the schema, no dependence on `search_path`, the validator, the
 * rendered SQL, and the default layout staying exactly as it was.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import {
  EMBED_GRANT_SCHEMA_SQL,
  INVITE_SCHEMA_SQL,
  RUNTIME_SCHEMA_SQL,
  SCHEMA_SQL,
  UPLOAD_TICKET_SCHEMA_SQL,
  assertPostgresSchemaName,
  createPostgresAdapter,
  postgresSchemaSql,
  type PgLike,
} from '../src/adapters/postgres/index.ts';
import { EVENTS_SCHEMA_SQL, createPostgresEventLog } from '../src/adapters/postgres/events.ts';
import { STATE_SCHEMA_SQL } from '../src/adapters/postgres/state.ts';
import { createPostgresSubscriptionStore, subscriptionsSchemaSql } from '../src/adapters/postgres/subscriptions.ts';
import { pgNames } from '../src/adapters/postgres/names.ts';
import { asArtifactId, type ArtifactEvent, type ArtifactMeta } from '../src/domain/artifact/artifact.ts';

const SCHEMA = 'artifactkit';

function pgliteLike(db: PGlite): PgLike {
  return {
    async query(text, values) {
      const result = await db.query(text, values ? [...values] : []);
      return { rows: result.rows as Record<string, unknown>[], rowCount: result.affectedRows ?? result.rows.length };
    },
  };
}

const NAMES = [
  'artifact_meta', 'artifact_version', 'artifact_blob', 'artifact_share', 'comment_thread', 'comment', 'artifact_state',
  'artifact_events', 'artifact_grant', 'artifact_document', 'artifact_upload_ticket', 'artifact_invite', 'artifact_view',
];

const tablesIn = async (db: PGlite, schema: string): Promise<string[]> =>
  (await db.query<{ n: string }>('select tablename as n from pg_tables where schemaname = $1 order by 1', [schema])).rows.map((r) => r.n);

const functionsIn = async (db: PGlite, schema: string): Promise<string[]> =>
  (await db.query<{ n: string }>(
    'select p.proname as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = $1 order by 1',
    [schema],
  )).rows.map((r) => r.n);

const meta = (id: string): ArtifactMeta => ({
  id: asArtifactId(id),
  title: 'Queue',
  description: '',
  owner: 'alex',
  version: 1,
  versions: [{ version: 1, bytes: 5, createdAt: '2026-01-01T00:00:00.000Z', createdBy: 'alex' }],
  shareToken: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

describe('schema name validation', () => {
  const accepted = ['artifactkit', 'artifactkit_v2', '_private', 'a', 'public', 'x'.repeat(63)];
  for (const name of accepted) {
    it(`accepts ${name.length > 20 ? `a ${name.length}-character name` : JSON.stringify(name)}`, () => {
      assert.equal(assertPostgresSchemaName(name), name);
      assert.doesNotThrow(() => createPostgresAdapter({ query: async () => ({ rows: [] }) }, { schema: name }));
    });
  }

  const refused: [string, unknown][] = [
    ['empty', ''],
    ['a double quote', 'a"b'],
    ['a quote that closes the identifier', 'x"; drop table artifact_meta; --'],
    ['a single quote', "a'b"],
    ['a dot', 'a.b'],
    ['a space', 'a b'],
    ['a semicolon', 'a;b'],
    ['a hyphen', 'my-schema'],
    ['a leading digit', '1abc'],
    ['upper case', 'Artifactkit'],
    ['a newline', 'a\nb'],
    ['a null byte', 'a\0b'],
    ['a non-ASCII letter', 'schéma'],
    ['64 characters', 'x'.repeat(64)],
    ['the pg_ prefix', 'pg_custom'],
    ['pg_catalog', 'pg_catalog'],
    ['pg_temp', 'pg_temp'],
    ['information_schema', 'information_schema'],
    ['a number', 7],
    ['null', null],
    ['an object', {}],
  ];
  for (const [label, value] of refused) {
    it(`refuses ${label}`, () => {
      assert.throws(() => assertPostgresSchemaName(value), TypeError);
      assert.throws(() => createPostgresAdapter({ query: async () => ({ rows: [] }) }, { schema: value as string }), TypeError);
      assert.throws(() => postgresSchemaSql({ schema: value as string }), TypeError);
    });
  }

  it('treats an absent schema as the default layout, not as an empty name', () => {
    assert.equal(pgNames().schema, null);
    assert.equal(pgNames({}).schema, null);
    assert.equal(pgNames({ schema: undefined }).schema, null);
  });
});

describe('the default layout is unchanged', () => {
  const adapter = createPostgresAdapter({ query: async () => ({ rows: [] }) });

  it('renders exactly the legacy concatenation, unqualified and without a create schema', () => {
    const legacy = `${SCHEMA_SQL}\n${STATE_SCHEMA_SQL}\n${EVENTS_SCHEMA_SQL}\n${RUNTIME_SCHEMA_SQL}\n${UPLOAD_TICKET_SCHEMA_SQL}\n${INVITE_SCHEMA_SQL}`;
    assert.equal(adapter.schema, legacy);
    assert.equal(postgresSchemaSql(), legacy);
    assert.equal(adapter.schemaName, null);
    assert.doesNotMatch(adapter.schema, /create schema/i);
    assert.match(adapter.schema, /create table if not exists artifact_meta \(/);
  });

  it('adds the opt-in embed grant table only when asked', () => {
    assert.doesNotMatch(postgresSchemaSql(), /artifact_embed_grant/);
    assert.equal(postgresSchemaSql({ embedGrants: true }), `${postgresSchemaSql()}\n${EMBED_GRANT_SCHEMA_SQL}`);
  });
});

describe('the rendered schema SQL', () => {
  const sql = postgresSchemaSql({ schema: SCHEMA, embedGrants: true });

  it('creates the schema first and is what the adapter exposes', () => {
    assert.ok(sql.startsWith('create schema if not exists "artifactkit";'));
    const adapter = createPostgresAdapter({ query: async () => ({ rows: [] }) }, { schema: SCHEMA });
    assert.equal(adapter.schema, postgresSchemaSql({ schema: SCHEMA }));
    assert.equal(adapter.schemaName, SCHEMA);
  });

  it('never names one of the adapter tables without the schema', () => {
    for (const name of NAMES.concat('artifact_embed_grant')) {
      const bare = new RegExp(`(?<![\\w."])${name}(?![\\w])`, 'g');
      const lines = sql.split('\n').filter((line) => bare.test(line) && !line.trim().startsWith('--'));
      // An index name (`create index if not exists artifact_x_y on ...`) legitimately starts with a table
      // name, and the ticket function's advisory lock key is a plain string, not an object reference.
      for (const line of lines) {
        assert.match(line, /create (unique )?index if not exists|advisory_xact_lock/, `unqualified ${name}: ${line}`);
      }
    }
  });

  it('applies twice, and creates every table and function inside the schema only', async () => {
    const db = new PGlite();
    await db.exec(sql);
    await db.exec(sql);
    assert.deepEqual(await tablesIn(db, SCHEMA), [...NAMES, 'artifact_embed_grant'].sort());
    assert.deepEqual(await tablesIn(db, 'public'), []);
    assert.deepEqual(await functionsIn(db, 'public'), []);
    const inside = await functionsIn(db, SCHEMA);
    assert.ok(inside.includes('artifactkit_grant_put') && inside.includes('artifact_upload_ticket_put') && inside.includes('artifactkit_doc_rank'));
    await db.close();
  });
});

describe('living next to a host that already has these table names', () => {
  /** A database whose `public` schema already owns names the adapter would use, with different columns. */
  async function hostDatabase(): Promise<PGlite> {
    const db = new PGlite();
    await db.exec(`
      create table public.artifact_meta (slug text primary key, owner_email text, payload jsonb);
      create table public.comment (id serial primary key, text_body text);
      create table public.artifact_state (k text primary key);
      create table public.artifact_events (n integer);
      create table public.artifact_invite (who text);
      create table public.artifact_blob (path text);
      create table public.artifact_view (n integer);
      insert into public.artifact_blob values ('host-blob');
      create function public.artifact_upload_ticket_put(integer) returns integer language sql as 'select 1';
      insert into public.artifact_meta values ('host-row', 'host@example.com', '{"kept": true}');
      insert into public.comment (text_body) values ('host comment');
      insert into public.artifact_state values ('host-key');
    `);
    return db;
  }

  const snapshot = async (db: PGlite) => ({
    tables: await tablesIn(db, 'public'),
    functions: await functionsIn(db, 'public'),
    meta: (await db.query('select * from public.artifact_meta order by 1')).rows,
    columns: (await db.query("select table_name, column_name from information_schema.columns where table_schema = 'public' order by 1, ordinal_position")).rows,
    comments: (await db.query('select * from public.comment')).rows,
    state: (await db.query('select * from public.artifact_state')).rows,
    blob: (await db.query('select * from public.artifact_blob')).rows,
  });

  it('without the option, the adapter would silently no-op on the host table (the problem being solved)', async () => {
    const db = await hostDatabase();
    const adapter = createPostgresAdapter(pgliteLike(db));
    // `create table if not exists` skips the existing differently-shaped table, so the first query fails.
    await db.exec(adapter.schema).catch(() => undefined);
    await assert.rejects(adapter.store.get(asArtifactId('art_x000000000000000')));
    await db.close();
  });

  it('works end to end in its own schema and leaves the host objects exactly as they were', async () => {
    const db = await hostDatabase();
    const before = await snapshot(db);
    const adapter = createPostgresAdapter(pgliteLike(db), { schema: SCHEMA });
    await db.exec(adapter.schema);

    // artifact + body + share
    const id = asArtifactId('art_collide100000000');
    await adapter.bodies.put(`${id}/1`, '<p>hello</p>');
    await adapter.store.put(meta(id), { expectVersion: null });
    assert.equal((await adapter.store.get(id))?.title, 'Queue');
    assert.equal(await adapter.bodies.get(`${id}/1`), '<p>hello</p>');
    assert.equal((await adapter.store.list('alex')).length, 1);
    await adapter.store.putShare('tok', id);
    assert.equal(await adapter.store.resolveShare('tok'), id);

    // comments
    await adapter.comments.putThread({
      id: 'thr_1', artifactId: id, anchor: { anchorId: null, anchorText: null, version: 1 }, status: 'open',
      comments: [{ id: 'c1', authorId: 'u', authorName: 'U', body: 'hi', origin: null, createdAt: '2026-01-01T00:00:00.000Z' }],
      createdAt: '2026-01-01T00:00:00.000Z', resolvedAt: null,
    } as never);
    assert.equal((await adapter.comments.listThreads(id)).length, 1);

    // state, events, grants, docs, tickets, invites, embeds
    const entry = { artifactId: id, scope: 'shared', key: 'k', value: 'v', rev: 1, bytes: 1, updatedAt: '2026-01-01T00:00:00.000Z' };
    assert.equal((await adapter.state.put(entry)).rev, 1);
    assert.equal((await adapter.state.put(entry)).rev, 2);
    const seq = await adapter.events.append([{ artifactId: id, event: { type: 'artifact.published', id, version: 1, by: 'alex' } as ArtifactEvent, at: '2026-01-01T00:00:00.000Z' }]);
    assert.equal(seq.length, 1);
    assert.equal((await adapter.events.since(id, 0, 10)).length, 1);
    await adapter.grants.put({ artifactId: id, subject: { kind: 'link' }, level: 'view', createdAt: 't', createdBy: 'alex' });
    assert.equal((await adapter.grants.list(id)).length, 1);
    await adapter.docs.put(id, { path: 'tasks/t1', data: { n: 1 }, version: 1, createdAt: 't', updatedAt: 't', updatedBy: 'u' });
    assert.deepEqual((await adapter.docs.get(id, 'tasks/t1'))?.data, { n: 1 });
    await adapter.tickets.put({ id: 'tk1', scope: 'new', operation: 'publish', owner: 'alex', expiresAt: Math.floor(Date.now() / 1000) + 60, maxBytes: 10, params: {} });
    assert.equal((await adapter.tickets.take('tk1', Math.floor(Date.now() / 1000)))?.id, 'tk1');
    const invite = await adapter.invites.record({ artifactId: id, email: 'jay@example.com', role: 'commenter', tokenHash: 'h1', expiresAt: null });
    assert.ok(invite);
    await adapter.invites.recordView({ artifactId: id, tokenHash: 'h1', source: 'link', version: 1, userAgent: 'UA' });
    assert.equal((await adapter.invites.byTokenHash('h1'))?.viewCount, 1);
    assert.equal(await adapter.invites.markEngagement({ email: 'jay@example.com', kind: 'opened', at: '2026-01-02T00:00:00.000Z' }), true);
    await adapter.bodies.put(`${id}/proposal-1`, '<p>blob</p>');
    assert.equal(await adapter.bodies.get(`${id}/proposal-1`), '<p>blob</p>');
    await adapter.store.put({ ...meta(id), version: 1 });
    assert.equal(await adapter.bodies.removeArtifact(id), 2);
    assert.equal(await adapter.state.removeArtifact?.(id), 1);
    assert.equal(await adapter.invites.removeArtifact?.(id), 1);
    await adapter.store.remove(id);
    assert.equal(await adapter.store.get(id), null);
    assert.deepEqual(await adapter.comments.listThreads(id), [], 'remove also swept the comment threads');

    // nothing changed outside the schema: same tables, functions, columns and rows as before
    assert.deepEqual(await snapshot(db), before);
    assert.deepEqual(await tablesIn(db, SCHEMA), NAMES.slice().sort());
    await db.close();
  });

  it('opt-in stores follow the same schema (embed grants, subscriptions) and still leave the host alone', async () => {
    const db = await hostDatabase();
    const before = await snapshot(db);
    const adapter = createPostgresAdapter(pgliteLike(db), { schema: SCHEMA });
    await db.exec(postgresSchemaSql({ schema: SCHEMA, embedGrants: true }));
    await db.exec(subscriptionsSchemaSql(pgNames({ schema: SCHEMA })));
    const grant = {
      artifactId: 'art_e000000000000000', id: 'e1', tokenDigest: 'd', createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-02-01T00:00:00.000Z', origins: ['https://example.com'], version: null,
    };
    assert.equal(await adapter.embeds.insert(grant as never), true);
    assert.equal((await adapter.embeds.list(asArtifactId('art_e000000000000000'))).length, 1);

    const subs = createPostgresSubscriptionStore(pgliteLike(db), { schema: SCHEMA });
    await subs.put({
      id: 'sub_1', ownerId: 'p1', url: 'https://example.com/h', secret: 's', kinds: [], artifactIds: [],
      active: true, cursor: 0, createdAt: '2026-01-01T00:00:00.000Z', consecutiveFailures: 0,
    });
    assert.equal((await subs.list('p1')).length, 1);
    await subs.deadLetter({ subscriptionId: 'sub_1', seq: 1, kind: 'artifact.updated', attempts: 1, lastError: 'x', at: '2026-01-01T00:00:00.000Z' });
    assert.equal((await subs.deadLetters('sub_1')).length, 1);
    await subs.remove('sub_1');
    assert.equal((await subs.deadLetters('sub_1')).length, 0);

    assert.deepEqual(await snapshot(db), before);
    assert.deepEqual(await tablesIn(db, SCHEMA), [...NAMES, 'artifact_dead_letters', 'artifact_embed_grant', 'artifact_subscriptions'].sort());
    await db.close();
  });

  it('two schemas in one database are independent installs', async () => {
    const db = new PGlite();
    const a = createPostgresAdapter(pgliteLike(db), { schema: 'tenant_a' });
    const b = createPostgresAdapter(pgliteLike(db), { schema: 'tenant_b' });
    await db.exec(a.schema);
    await db.exec(b.schema);
    await a.store.put(meta('art_same000000000000'), { expectVersion: null });
    assert.equal(await b.store.get(asArtifactId('art_same000000000000')), null);
    await b.store.put({ ...meta('art_same000000000000'), title: 'Other' }, { expectVersion: null });
    assert.equal((await a.store.get(asArtifactId('art_same000000000000')))?.title, 'Queue');
    assert.equal((await b.store.get(asArtifactId('art_same000000000000')))?.title, 'Other');
    const [ea] = await a.events.append([{ artifactId: asArtifactId('art_same000000000000'), event: { type: 'artifact.published', id: asArtifactId('art_same000000000000'), version: 1, by: 'x' } as ArtifactEvent, at: '2026-01-01T00:00:00.000Z' }]);
    assert.equal((await b.events.since(asArtifactId('art_same000000000000'), 0, 10)).length, 0);
    assert.ok(ea);
    await db.close();
  });
});

describe('search_path independence', () => {
  it('runs every store with an empty search path, because every name is qualified', async () => {
    const db = new PGlite();
    const adapter = createPostgresAdapter(pgliteLike(db), { schema: SCHEMA });
    await db.exec(adapter.schema);
    await db.exec("set search_path = ''");
    const id = asArtifactId('art_sp00000000000000');
    await adapter.bodies.put(`${id}/1`, '<p/>');
    await adapter.store.put(meta(id), { expectVersion: null });
    assert.equal((await adapter.store.get(id))?.id, id);
    await adapter.grants.put({ artifactId: id, subject: { kind: 'link' }, level: 'view', createdAt: 't', createdBy: 'a' });
    assert.equal((await adapter.grants.list(id)).length, 1);
    assert.equal(await adapter.docs.put(id, { path: 'a/b', data: { x: 1 }, version: 1, createdAt: 't', updatedAt: 't', updatedBy: 'u' }), true);
    assert.equal((await adapter.docs.list(id, 'a')).length, 1);
    const found = await adapter.docs.query?.(id, 'a', { where: [{ field: 'x', op: '==', value: 1 }], limit: 10 } as never);
    assert.ok(found, 'the native query ran');
    const log = createPostgresEventLog(pgliteLike(db), { schema: SCHEMA });
    assert.equal((await log.append([{ artifactId: id, event: { type: 'artifact.published', id, version: 1, by: 'a' } as ArtifactEvent, at: '2026-01-01T00:00:00.000Z' }])).length, 1);
    await db.close();
  });
});

describe('a missing install says so', () => {
  it('reports the schema is not installed when it does not exist', async () => {
    const db = new PGlite();
    const adapter = createPostgresAdapter(pgliteLike(db), { schema: 'never_installed' });
    await assert.rejects(adapter.store.get(asArtifactId('art_x000000000000000')), /schema is not installed or is out of date/);
    await assert.rejects(adapter.grants.list(asArtifactId('art_x000000000000000')), /schema is not installed or is out of date/);
    await db.close();
  });
});

