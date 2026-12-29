/**
 * Postgres adapter. The strong one: real transactions, a version guard that cannot race, and the
 * same tables the comment layer needs (a comment thread joined to a staff user is SQL, not key-value).
 *
 * The pool is injected as a three-method interface, so this works with `pg`, `postgres` (porsager),
 * Prisma's `$queryRaw`, or a Durable Object's SQLite — anything that can run parameterised SQL.
 *
 * Bodies are buffered until the metadata write and flushed in the same transaction as the version
 * row: that is what `transactionalBodies: true` means, and it is why the use cases can write a body
 * and a metadata row through two ports without leaving a row that points at nothing.
 */

import type { ArtifactId, ArtifactMeta } from '../../domain/artifact/artifact.ts';
import type { DeclaredCapabilities } from '../../domain/capability/registry.ts';
import type { ThreadId, ThreadState } from '../../domain/comment/thread.ts';
import { readOrigin } from '../../domain/comment/origin.ts';
import { readSuggestion, suggestionOf } from '../../domain/comment/suggestion.ts';
import { conflict, invalid, unsupported } from '../../domain/errors.ts';
import type { ArtifactStore, BodyStore, CommentStore, DocStore, GrantStore, InviteStore, StateStore, UploadTicketLedger, StoreMetadataOptions, SuggestionStoreOption } from '../../ports/index.ts';
import { POSTGRES_DIALECT, postgresDialect, runtimeSchemaSql } from '../sql/runtime-schema.ts';
import { createRpcDocStore, createRpcGrantStore, type RpcCall, type RpcDocStoreOptions } from '../sql/rpc-stores.ts';
import { createPostgresStateStore, stateSchemaSql } from './state.ts';
import { createPostgresEventLog, eventsSchemaSql } from './events.ts';
import { createPostgresTicketLedger, uploadTicketSchemaSql } from './tickets.ts';
import { createPostgresEmbedGrantStore, embedGrantSchemaSql } from './embed-grants.ts';
import { createPostgresInviteStore, inviteSchemaSql } from './invite.ts';
import { DEFAULT_NAMES, pgNames, type PgNames, type PgSchemaOption } from './names.ts';
import type { EmbedGrantStore } from '../../ports/embed-grant-store.ts';

export { UPLOAD_TICKET_SCHEMA_SQL, uploadTicketSchemaSql } from './tickets.ts';
export { EMBED_GRANT_SCHEMA_SQL, createPostgresEmbedGrantStore, embedGrantSchemaSql } from './embed-grants.ts';
export { INVITE_SCHEMA_SQL, inviteSchemaSql } from './invite.ts';
export { assertSchemaName as assertPostgresSchemaName } from '../sql/identifier.ts';
export { pgNames, type PgNames, type PgSchemaOption } from './names.ts';

export interface PgResult {
  readonly rows: Record<string, unknown>[];
  readonly rowCount?: number;
}
export interface PgLike {
  query(text: string, values?: readonly unknown[]): Promise<PgResult>;
}

export interface PgAdapter {
  readonly store: ArtifactStore;
  readonly bodies: BodyStore;
  readonly comments: CommentStore;
  readonly state: StateStore;
  readonly events: ReturnType<typeof createPostgresEventLog>;
  /** Who besides the owner may use an artifact (ADR 0007). */
  readonly grants: GrantStore;
  /** Opt-in. Apply EMBED_GRANT_SCHEMA_SQL before wiring the store to the host. */
  readonly embeds: EmbedGrantStore;
  /** The `db` capability's documents, with native queries and atomic batches (ADR 0007). */
  readonly docs: DocStore;
  /** One-time upload tickets (ADR 0007 section 8): shared across instances, `take` is one atomic delete. */
  readonly tickets: UploadTicketLedger;
  /** Who was invited and what happened to it (ADR 0009). */
  readonly invites: InviteStore;
  /** Run once at boot (idempotent). Exported as a string so deployments can paste it into a migration. */
  readonly schema: string;
  /** The schema every object lives in, or null for the default layout (unqualified names). */
  readonly schemaName: string | null;
}

export interface PostgresAdapterOptions extends RpcDocStoreOptions, PgSchemaOption, StoreMetadataOptions, SuggestionStoreOption {}

const coreSchemaSql = (names: PgNames): string => {
  const q = names.qualify;
  return `${names.createSchema}
create table if not exists ${q('artifact_meta')} (
  id           text primary key,
  title        text not null,
  description  text not null default '',
  owner        text not null,
  version      integer not null,
  share_token  text,
  created_at   timestamptz not null,
  updated_at   timestamptz not null
);
create unique index if not exists artifact_meta_share_token on ${q('artifact_meta')} (share_token) where share_token is not null;
create index if not exists artifact_meta_owner on ${q('artifact_meta')} (owner, updated_at desc);

-- bodies live here; deliberately no foreign key so the BodyStore can own their lifecycle
create table if not exists ${q('artifact_version')} (
  artifact_id  text not null,
  version      integer not null,
  body         text not null,
  bytes        integer not null,
  created_by   text not null,
  created_at   timestamptz not null,
  primary key (artifact_id, version)
);

-- Bodies whose key is not "artifactId/version" (a proposal or draft body a host stores, for example).
-- Written through immediately, never buffered, so nothing is silently dropped; swept with the artifact.
create table if not exists ${q('artifact_blob')} (
  artifact_id  text not null,
  name         text not null,
  body         text not null,
  updated_at   timestamptz not null default now(),
  primary key (artifact_id, name)
);

create table if not exists ${q('artifact_share')} (
  token        text primary key,
  artifact_id  text not null references ${q('artifact_meta')}(id) on delete cascade
);

create table if not exists ${q('comment_thread')} (
  id           text primary key,
  artifact_id  text not null,
  version      integer not null,
  anchor_id    text,
  anchor_text  text,
  status       text not null default 'open',
  created_at   timestamptz not null,
  resolved_at  timestamptz
);
create index if not exists comment_thread_artifact on ${q('comment_thread')} (artifact_id, created_at);

create table if not exists ${q('comment')} (
  id           text primary key,
  thread_id    text not null references ${q('comment_thread')}(id) on delete cascade,
  author_id    text,
  author_name  text not null,
  body         text not null,
  created_at   timestamptz not null
);
create index if not exists comment_thread_id on ${q('comment')} (thread_id, created_at);

-- ADR 0010: the declared origin of an agent-authored comment. One nullable JSON column, so every comment
-- written before it (and every human comment) reads as null. A host that owns its own tables adds this
-- single statement before enabling agentComments; see docs/comments.md.
alter table ${q('comment')} add column if not exists origin jsonb;

-- ADR 0016: the edit a comment proposes, and what became of it. Nullable; null for every ordinary comment. Only read
-- or written by an adapter created with { keepsSuggestions: true }; every other adapter never names the column.
alter table ${q('comment')} add column if not exists suggestion jsonb;

-- ADR 0007: the runtime declaration a page published. Nullable, so rows written before it are valid
-- and an older adapter that never names these columns neither fails nor erases them.
alter table ${q('artifact_meta')} add column if not exists capabilities jsonb;
alter table ${q('artifact_meta')} add column if not exists contract text;

-- The passphrase on the share link, as a one-way hash (application/share-password.ts). Nullable for the
-- same reason as the declaration columns: rows written before it are valid, and an older adapter that
-- never names the column neither fails nor erases it.
alter table ${q('artifact_meta')} add column if not exists share_password_hash text;

-- ADR 0011: the publisher's organisation, advisory metadata for the host's own policy. Nullable and only read
-- or written by an adapter created with { keepsOwnerOrg: true }; every other adapter never names the column.
alter table ${q('artifact_meta')} add column if not exists owner_org text;

-- ADR 0011: who may see the artifact beyond its owner ('team'; null reads as private). Nullable and only read or
-- written by an adapter created with { keepsVisibility: true }; every other adapter never names the column.
alter table ${q('artifact_meta')} add column if not exists visibility text;
`;
};

export const SCHEMA_SQL = coreSchemaSql(DEFAULT_NAMES);

/** Grants and documents (ADR 0007 step 5): tables, helper functions and the entry points the adapter calls. */
export const RUNTIME_SCHEMA_SQL = runtimeSchemaSql(POSTGRES_DIALECT);

/**
 * The whole schema, rendered for a chosen home: everything `adapter.schema` runs, as a string a host can
 * paste into its own migration tool. With `{ schema: 'artifactkit' }` it starts with
 * `create schema if not exists "artifactkit"` and creates every table, index and function inside it;
 * with no option it is the unqualified layout this package has always used.
 *
 * Pass `embedGrants: true` to append the opt-in embed grant table (what `EMBED_GRANT_SCHEMA_SQL` holds).
 */
export function postgresSchemaSql(options: PgSchemaOption & { readonly embedGrants?: boolean } = {}): string {
  const names = pgNames(options);
  const parts = [
    coreSchemaSql(names),
    stateSchemaSql(names),
    eventsSchemaSql(names),
    runtimeSchemaSql(postgresDialect(names.schema ?? undefined)),
    uploadTicketSchemaSql(names),
    inviteSchemaSql(names),
  ];
  if (options.embedGrants) parts.push(embedGrantSchemaSql(names));
  return parts.join('\n');
}

const iso = (value: unknown): string => new Date(value as string | Date).toISOString();

/**
 * `<artifactId>/<version>` is a version body; any other `<artifactId>/<name>` is a blob. A key with no
 * artifact prefix is refused loudly: no sweep could ever find it, and dropping it silently is what
 * this function exists to prevent.
 */
function parseBodyKey(key: string):
  | { kind: 'version'; artifactId: string; version: number }
  | { kind: 'blob'; artifactId: string; name: string } {
  const slash = key.indexOf('/');
  if (slash <= 0 || slash === key.length - 1) throw invalid('A body key must be "<artifactId>/<version>" or "<artifactId>/<name>"', { key });
  const artifactId = key.slice(0, slash);
  const rest = key.slice(slash + 1);
  return /^[1-9]\d*$/.test(rest) ? { kind: 'version', artifactId, version: Number(rest) } : { kind: 'blob', artifactId, name: rest };
}

const isJson = (value: unknown): boolean => value !== null && typeof value === 'object';

/**
 * Call one of the runtime functions with named arguments. Function and parameter names come from
 * constants in this package, never from a caller; values always travel as bind parameters.
 */
function callFunction(pool: PgLike, home: PgNames): RpcCall {
  return async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const names = Object.keys(args);
    const params = names.map((name, i) => `${name} => $${i + 1}${isJson(args[name]) ? '::jsonb' : ''}`);
    const values = names.map((name) => (isJson(args[name]) ? JSON.stringify(args[name]) : args[name]));
    const result = await pool.query(`select ${home.qualify(fn)}(${params.join(', ')}) as result`, values);
    return (result.rows[0] as { result: T }).result;
  };
}

/** A missing function or column means the migration has not been (re)run: say so instead of surfacing a bare SQL error. */
function outOfDate(error: unknown): unknown {
  const code = (error as { code?: string } | null)?.code;
  if (code === '42883' || code === '42703' || code === '42P01' || code === '3F000') {
    return new Error(
      'artifactkit schema is not installed or is out of date. Run adapter.schema (idempotent) with a privileged connection, then retry.',
      { cause: error },
    );
  }
  return error;
}

export function createPostgresAdapter(rawPool: PgLike, options: PostgresAdapterOptions = {}): PgAdapter {
  const names = pgNames(options);
  const q = names.qualify;
  const sub: PgSchemaOption = names.schema === null ? {} : { schema: names.schema };
  const pool: PgLike = {
    async query(text, values) {
      try {
        return await rawPool.query(text, values);
      } catch (error) {
        throw outOfDate(error);
      }
    },
  };
  /** Bodies written by this request, not yet flushed with their metadata. */
  const pending = new Map<string, string>();

  /** Persist any version rows this aggregate brought along, with their buffered bodies. */
  const writeVersions = async (meta: ArtifactMeta): Promise<void> => {
    for (const entry of meta.versions) {
      const key = `${meta.id}/${entry.version}`;
      const body = pending.get(key);
      if (body === undefined) continue; // an older version already stored, or nothing new
      await pool.query(
        `insert into ${q('artifact_version')} (artifact_id, version, body, bytes, created_by, created_at)
         values ($1,$2,$3,$4,$5,$6)
         on conflict (artifact_id, version) do update set body = excluded.body, bytes = excluded.bytes`,
        [meta.id, entry.version, body, entry.bytes, entry.createdBy, entry.createdAt],
      );
      pending.delete(key);
    }
  };

  const events = createPostgresEventLog(pool, sub);
  const keepsOwnerOrg = options.keepsOwnerOrg === true;
  const keepsVisibility = options.keepsVisibility === true;
  const keepsSuggestions = options.keepsSuggestions === true;
  // The column list is unchanged unless the host opted in, so the default SQL is what it always was.
  const metaColumns = `id, title, description, owner, version, share_token, created_at, updated_at, capabilities, contract, share_password_hash${keepsOwnerOrg ? ', owner_org' : ''}${keepsVisibility ? ', visibility' : ''}`;
  const withVersions = async (rows: Record<string, unknown>[]): Promise<ArtifactMeta[]> => {
    if (rows.length === 0) return [];
    // One query for every row's versions, so a long list is two round trips rather than one per artifact.
    const all = await pool.query(
      `select artifact_id, version, bytes, created_by, created_at from ${q('artifact_version')}
        where artifact_id = any($1::text[]) order by artifact_id, version asc`,
      [rows.map((row) => row.id as string)],
    );
    const byArtifact = new Map<string, Record<string, unknown>[]>();
    for (const version of all.rows) {
      const key = version.artifact_id as string;
      const list = byArtifact.get(key);
      if (list) list.push(version); else byArtifact.set(key, [version]);
    }
    return rows.map((row) => toMeta(row, byArtifact.get(row.id as string) ?? []));
  };
  const store: ArtifactStore = {
    defaultEventLog: events,
    capabilities: { atomicConditionalWrite: true, consistentListings: true, transactionalBodies: true, keepsRuntimeDeclaration: true, ...(keepsOwnerOrg ? { keepsOwnerOrg: true } : {}), ...(keepsVisibility ? { keepsVisibility: true } : {}) },

    async get(id) {
      const meta = await pool.query(
        `select ${metaColumns}
           from ${q('artifact_meta')} where id = $1`,
        [id],
      );
      const row = meta.rows[0];
      if (!row) return null;
      const versions = await pool.query(
        `select version, bytes, created_by, created_at from ${q('artifact_version')}
          where artifact_id = $1 order by version asc`,
        [id],
      );
      return toMeta(row, versions.rows);
    },

    async put(meta, options) {
      const expect = options?.expectVersion;
      if (expect === null) {
        // Optional columns are appended in a fixed order, so the placeholders follow the values.
        const extra: { column: string; value: string | null }[] = [
          ...(keepsOwnerOrg ? [{ column: 'owner_org', value: meta.ownerOrg ?? null }] : []),
          ...(keepsVisibility ? [{ column: 'visibility', value: meta.visibility ?? null }] : []),
        ];
        const inserted = await pool.query(
          `insert into ${q('artifact_meta')} (id, title, description, owner, version, share_token, created_at, updated_at, capabilities, contract, share_password_hash${extra.map((e) => `, ${e.column}`).join('')})
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11${extra.map((_, i) => `,$${12 + i}`).join('')})
           on conflict (id) do nothing
           returning id`,
          [meta.id, meta.title, meta.description, meta.owner, meta.version, meta.shareToken, meta.createdAt, meta.updatedAt, ...declaration(meta), ...extra.map((e) => e.value)],
        );
        if (inserted.rows.length === 0) throw conflict('An artifact with this id already exists', { id: meta.id });
        await writeVersions(meta);
        return;
      }

      if (typeof expect === 'number') {
        const guardUpdatedAt = options?.expectUpdatedAt;
        // Compared to the millisecond: that is the precision the kit writes, whatever the column keeps.
        const updated = await pool.query(
          `update ${q('artifact_meta')}
              set title = $2, description = $3, version = $4, share_token = $5, updated_at = $6,
                  capabilities = $8::jsonb, contract = $9, share_password_hash = $10${keepsVisibility ? ', visibility = $11' : ''}
            where id = $1 and version = $7${guardUpdatedAt === undefined ? '' : ` and date_trunc('milliseconds', updated_at) = $${keepsVisibility ? 12 : 11}::timestamptz`}
            returning id`,
          [meta.id, meta.title, meta.description, meta.version, meta.shareToken, meta.updatedAt, expect, ...declaration(meta), ...(keepsVisibility ? [meta.visibility ?? null] : []), ...(guardUpdatedAt === undefined ? [] : [guardUpdatedAt])],
        );
        if (updated.rows.length === 0) {
          const current = await pool.query(`select version from ${q('artifact_meta')} where id = $1`, [meta.id]);
          if (current.rows.length === 0) throw conflict('No such artifact', { id: meta.id });
          throw conflict('The artifact changed since it was read', {
            id: meta.id,
            expectedVersion: expect,
            currentVersion: current.rows[0]?.version,
          });
        }
        await writeVersions(meta);
        return;
      }

      // No expectation: a plain replace (used by share/unshare, which do not change the version).
      const updated = await pool.query(
        `update ${q('artifact_meta')} set title = $2, description = $3, version = $4, share_token = $5, updated_at = $6,
                capabilities = $7::jsonb, contract = $8, share_password_hash = $9${keepsVisibility ? ', visibility = $10' : ''}
          where id = $1 returning id`,
        [meta.id, meta.title, meta.description, meta.version, meta.shareToken, meta.updatedAt, ...declaration(meta), ...(keepsVisibility ? [meta.visibility ?? null] : [])],
      );
      if (updated.rows.length === 0) throw conflict('No such artifact', { id: meta.id });
    },

    async remove(id) {
      // One statement, so the metadata and its comment threads go together or not at all. (The comment
      // rows follow their thread through the foreign key; `comment_thread.artifact_id` deliberately has
      // none, so an older schema without one is swept here too.)
      await pool.query(
        `with gone as (delete from ${q('comment_thread')} where artifact_id = $1)
         delete from ${q('artifact_meta')} where id = $1`,
        [id],
      );
    },

    async list(owner, options) {
      const rows = await pool.query(
        `select ${metaColumns}
           from ${q('artifact_meta')} where owner = $1 order by updated_at desc limit $2`,
        [owner, options?.limit ?? 50],
      );
      return withVersions(rows.rows);
    },

    ...(keepsVisibility
      ? {
          async listVisible(query: { owner: string; org?: string; limit: number }) {
            // The same rule as `isVisibleTo` (domain/visibility.ts). The organisation is only consulted when this
            // adapter keeps it; an artifact that records none is admitted to any caller's organisation.
            const orgMatch = keepsOwnerOrg ? ' and (owner_org is null or owner_org = $2)' : '';
            const orgParams = keepsOwnerOrg ? [query.org ?? null] : [];
            if (query.limit <= 0) {
              // No page was asked for, so no row can carry the count: ask for it alone.
              const counted = await pool.query(
                `select count(*) as total_count from ${q('artifact_meta')} where owner = $1 or (visibility = 'team'${orgMatch})`,
                [query.owner, ...orgParams],
              );
              return { items: [], total: Number(counted.rows[0]?.total_count ?? 0) };
            }
            const rows = await pool.query(
              `select ${metaColumns}, count(*) over () as total_count
                 from ${q('artifact_meta')}
                where owner = $1 or (visibility = 'team'${orgMatch})
                order by updated_at desc limit $${keepsOwnerOrg ? 3 : 2}`,
              [query.owner, ...orgParams, query.limit],
            );
            const total = rows.rows.length === 0 ? 0 : Number(rows.rows[0]!.total_count);
            return { items: await withVersions(rows.rows), total };
          },
        }
      : {}),

    async putShare(token, id) {
      await pool.query(
        `insert into ${q('artifact_share')} (token, artifact_id) values ($1,$2)
         on conflict (token) do update set artifact_id = excluded.artifact_id`,
        [token, id],
      );
    },
    async resolveShare(token) {
      const result = await pool.query(`select artifact_id from ${q('artifact_share')} where token = $1`, [token]);
      return (result.rows[0]?.artifact_id as ArtifactId | undefined) ?? null;
    },
    async removeShare(token) {
      await pool.query(`delete from ${q('artifact_share')} where token = $1`, [token]);
    },
  };

  const bodies: BodyStore = {
    async put(key, html) {
      const parsed = parseBodyKey(key);
      if (parsed.kind === 'version') {
        pending.set(key, html); // flushed with the metadata row, in one transaction
        return;
      }
      // Not a version body, so no metadata write will ever carry it: persist it now rather than buffer
      // it forever (the buffer is per instance and is never flushed for such a key).
      await pool.query(
        `insert into ${q('artifact_blob')} (artifact_id, name, body, updated_at) values ($1,$2,$3,now())
         on conflict (artifact_id, name) do update set body = excluded.body, updated_at = excluded.updated_at`,
        [parsed.artifactId, parsed.name, html],
      );
    },
    async get(key) {
      const parsed = parseBodyKey(key);
      if (parsed.kind === 'blob') {
        const result = await pool.query(`select body from ${q('artifact_blob')} where artifact_id = $1 and name = $2`, [parsed.artifactId, parsed.name]);
        return (result.rows[0]?.body as string | undefined) ?? null;
      }
      const buffered = pending.get(key);
      if (buffered !== undefined) return buffered;
      const result = await pool.query(
        `select body from ${q('artifact_version')} where artifact_id = $1 and version = $2`,
        [parsed.artifactId, parsed.version],
      );
      return (result.rows[0]?.body as string | undefined) ?? null;
    },
    async removeArtifact(id) {
      for (const key of [...pending.keys()]) if (key.startsWith(`${id}/`)) pending.delete(key);
      const versions = await pool.query(`delete from ${q('artifact_version')} where artifact_id = $1`, [id]);
      const blobs = await pool.query(`delete from ${q('artifact_blob')} where artifact_id = $1`, [id]);
      return (versions.rowCount ?? versions.rows.length) + (blobs.rowCount ?? blobs.rows.length);
    },
  };

  const comments: CommentStore = {
    ...(keepsSuggestions ? { keepsSuggestions: true } : {}),
    async listThreads(artifactId) {
      const threads = await pool.query(
        `select id, artifact_id, version, anchor_id, anchor_text, status, created_at, resolved_at
           from ${q('comment_thread')} where artifact_id = $1 order by created_at asc`,
        [artifactId],
      );
      return Promise.all(threads.rows.map((row) => hydrateThread(pool, q, row, keepsSuggestions)));
    },
    async getThread(id: ThreadId) {
      const thread = await pool.query(
        `select id, artifact_id, version, anchor_id, anchor_text, status, created_at, resolved_at
           from ${q('comment_thread')} where id = $1`,
        [id],
      );
      const row = thread.rows[0];
      return row ? hydrateThread(pool, q, row, keepsSuggestions) : null;
    },
    async putThread(state) {
      await pool.query(
        `insert into ${q('comment_thread')} (id, artifact_id, version, anchor_id, anchor_text, status, created_at, resolved_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8)
         on conflict (id) do update
           set status = excluded.status, resolved_at = excluded.resolved_at`,
        [
          state.id,
          state.artifactId,
          state.anchor.version,
          state.anchor.anchorId,
          state.anchor.anchorText,
          state.status,
          state.createdAt,
          state.resolvedAt,
        ],
      );
      for (const [index, comment] of state.comments.entries()) {
        const suggestion = suggestionOf(comment);
        // Dropping the patch would leave a comment that asks for nothing. Use cases refuse earlier; this is the backstop.
        if (suggestion && !keepsSuggestions) throw unsupported('This store does not keep suggestions: create it with keepsSuggestions and run its schema');
        await pool.query(
          suggestion
            // The one part of a comment that changes after it is written, and only once: from pending to its outcome.
            ? `insert into ${q('comment')} as c (id, thread_id, author_id, author_name, body, created_at, origin, suggestion)
               values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)
               on conflict (id) do update set suggestion = excluded.suggestion where c.suggestion->>'status' = 'pending'`
            : `insert into ${q('comment')} (id, thread_id, author_id, author_name, body, created_at, origin)
           values ($1,$2,$3,$4,$5,$6,$7::jsonb) on conflict (id) do nothing`,
          [
            comment.id,
            state.id,
            comment.authorId,
            comment.authorName,
            comment.body,
            comment.createdAt,
            comment.origin ? JSON.stringify(comment.origin) : null,
            ...(suggestion ? [JSON.stringify(suggestion)] : []),
          ],
        );
        void index;
      }
    },
    async removeArtifact(artifactId) {
      // `comment` rows follow their thread (on delete cascade).
      const result = await pool.query(`delete from ${q('comment_thread')} where artifact_id = $1`, [artifactId]);
      return result.rowCount ?? result.rows.length;
    },
  };

  return {
    store,
    bodies,
    comments,
    state: createPostgresStateStore(pool, sub),
    events,
    grants: createRpcGrantStore(callFunction(pool, names)),
    embeds: createPostgresEmbedGrantStore(pool, sub),
    docs: createRpcDocStore(callFunction(pool, names), options),
    tickets: createPostgresTicketLedger(pool, sub),
    invites: createPostgresInviteStore(pool, sub),
    schema: postgresSchemaSql(sub),
    schemaName: names.schema,
  };
}

function toMeta(row: Record<string, unknown>, versions: Record<string, unknown>[]): ArtifactMeta {
  return {
    id: row.id as ArtifactId,
    title: row.title as string,
    description: (row.description as string) ?? '',
    owner: row.owner as string,
    version: Number(row.version),
    versions: versions.map((v) => ({
      version: Number(v.version),
      bytes: Number(v.bytes),
      createdAt: iso(v.created_at),
      createdBy: v.created_by as string,
    })),
    shareToken: (row.share_token as string | null) ?? null,
    // Absent rather than null when there is no passphrase: metadata read here must equal what the
    // in-memory adapter returns for the same write.
    ...(row.share_password_hash == null ? {} : { sharePasswordHash: row.share_password_hash as string }),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...(typeof row.owner_org === 'string' && row.owner_org !== '' ? { ownerOrg: row.owner_org } : {}),
    ...(row.visibility === 'team' ? { visibility: 'team' as const } : {}),
    // A row with no declaration stays exactly as it was before ADR 0007 (no keys), so metadata read
    // from here equals what memory returns for the same publish.
    ...(row.capabilities == null
      ? {}
      : { capabilities: row.capabilities as DeclaredCapabilities, contract: (row.contract as string | null) ?? null }),
  };
}

/** The `capabilities`/`contract` columns for a write: both null when the artifact declares nothing. */
/** The `capabilities`/`contract`/`share_password_hash` columns for a write: null when unset. */
function declaration(meta: ArtifactMeta): [string | null, string | null, string | null] {
  return [
    meta.capabilities === undefined ? null : JSON.stringify(meta.capabilities),
    meta.contract ?? null,
    meta.sharePasswordHash ?? null,
  ];
}

async function hydrateThread(pool: PgLike, q: PgNames['qualify'], row: Record<string, unknown>, keepsSuggestions = false): Promise<ThreadState> {
  const comments = await pool.query(
    `select id, author_id, author_name, body, created_at, origin${keepsSuggestions ? ', suggestion' : ''} from ${q('comment')} where thread_id = $1 order by created_at asc, id asc`,
    [row.id as string],
  );
  return {
    id: row.id as ThreadId,
    artifactId: row.artifact_id as string,
    anchor: {
      anchorId: (row.anchor_id as string | null) ?? null,
      anchorText: (row.anchor_text as string | null) ?? null,
      version: Number(row.version),
    },
    status: row.status === 'resolved' ? 'resolved' : 'open',
    comments: comments.rows.map((c) => ({
      id: c.id as string,
      authorId: (c.author_id as string | null) ?? null,
      authorName: c.author_name as string,
      body: c.body as string,
      origin: readOrigin(c.origin),
      ...(keepsSuggestions && c.suggestion != null ? { suggestion: readSuggestion(c.suggestion) } : {}),
      createdAt: iso(c.created_at),
    })),
    createdAt: iso(row.created_at),
    resolvedAt: row.resolved_at ? iso(row.resolved_at) : null,
  };
}
