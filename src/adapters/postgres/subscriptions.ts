/**
 * Subscriptions and dead letters in Postgres.
 *
 * `advance` is deliberately a single UPDATE per field group rather than a read-modify-write in the
 * caller: two drains running at once (a cron and a manual `POST /api/webhooks/drain`) must not both
 * deliver the same batch, and the cursor moving under one of them is what tells it so.
 */

import type { DeadLetter, Subscription } from '../../domain/webhook.ts';
import type { PgLike } from './index.ts';
import { DEFAULT_NAMES, pgNames, type PgNames, type PgSchemaOption } from './names.ts';
import type { SubscriptionStore } from '../../ports/index.ts';

export const subscriptionsSchemaSql = (names: PgNames = DEFAULT_NAMES): string => {
  const subs = names.qualify('artifact_subscriptions');
  const dead = names.qualify('artifact_dead_letters');
  return `${names.createSchema}
create table if not exists ${subs} (
  id                    text primary key,
  owner_id              text not null,
  url                   text not null,
  secret                text not null,
  kinds                 jsonb not null default '[]'::jsonb,
  artifact_ids          jsonb not null default '[]'::jsonb,
  active                boolean not null default true,
  cursor                bigint not null default 0,
  consecutive_failures  integer not null default 0,
  pending               jsonb,
  created_at            timestamptz not null
);
create index if not exists artifact_subscriptions_owner on ${subs} (owner_id);

create table if not exists ${dead} (
  subscription_id  text not null,
  seq              bigint not null,
  kind             text not null,
  attempts         integer not null,
  last_error       text not null,
  at               timestamptz not null
);
create index if not exists artifact_dead_letters_subscription on ${dead} (subscription_id, seq);
`;
};

export const SUBSCRIPTIONS_SCHEMA_SQL = subscriptionsSchemaSql();

type Row = {
  id: string;
  owner_id: string;
  url: string;
  secret: string;
  kinds: unknown;
  artifact_ids: unknown;
  active: boolean;
  cursor: string | number;
  consecutive_failures: number;
  pending: unknown;
  created_at: Date | string;
};

const toSubscription = (row: Row): Subscription => ({
  id: row.id,
  ownerId: row.owner_id,
  url: row.url,
  secret: row.secret,
  kinds: (row.kinds as Subscription['kinds']) ?? [],
  artifactIds: (row.artifact_ids as string[]) ?? [],
  active: row.active,
  cursor: Number(row.cursor),
  consecutiveFailures: Number(row.consecutive_failures),
  createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  ...(row.pending === null || row.pending === undefined ? {} : { pending: row.pending as Subscription['pending'] }),
});

export function createPostgresSubscriptionStore(pool: PgLike, options?: PgSchemaOption): SubscriptionStore {
  const names = pgNames(options);
  const subs = names.qualify('artifact_subscriptions');
  const dead = names.qualify('artifact_dead_letters');
  return {
    async put(subscription) {
      await pool.query(
        `insert into ${subs}
           (id, owner_id, url, secret, kinds, artifact_ids, active, cursor, consecutive_failures, pending, created_at)
         values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10::jsonb, $11)
         on conflict (id) do update set
           url = excluded.url, secret = excluded.secret, kinds = excluded.kinds,
           artifact_ids = excluded.artifact_ids, active = excluded.active, cursor = excluded.cursor,
           consecutive_failures = excluded.consecutive_failures, pending = excluded.pending`,
        [
          subscription.id,
          subscription.ownerId,
          subscription.url,
          subscription.secret,
          JSON.stringify(subscription.kinds),
          JSON.stringify(subscription.artifactIds),
          subscription.active,
          subscription.cursor,
          subscription.consecutiveFailures,
          subscription.pending ? JSON.stringify(subscription.pending) : null,
          subscription.createdAt,
        ],
      );
    },

    async get(id) {
      const result = await pool.query(`select * from ${subs} where id = $1`, [id]);
      const row = result.rows[0] as Row | undefined;
      return row ? toSubscription(row) : null;
    },

    async list(ownerId) {
      const result = await pool.query(`select * from ${subs} where owner_id = $1 order by created_at`, [ownerId]);
      return (result.rows as unknown as Row[]).map(toSubscription);
    },

    async listAll() {
      const result = await pool.query(`select * from ${subs} where active = true order by created_at`);
      return (result.rows as unknown as Row[]).map(toSubscription);
    },

    async remove(id) {
      const result = await pool.query(`delete from ${subs} where id = $1`, [id]);
      await pool.query(`delete from ${dead} where subscription_id = $1`, [id]);
      return (result.rowCount ?? 0) > 0;
    },

    async advance(id, patch) {
      const sets: string[] = [];
      const values: unknown[] = [id];
      const push = (fragment: string, value: unknown) => {
        values.push(value);
        sets.push(fragment.replace('?', `$${values.length}`));
      };
      if (patch.cursor !== undefined) push('cursor = ?', patch.cursor);
      if (patch.consecutiveFailures !== undefined) push('consecutive_failures = ?', patch.consecutiveFailures);
      if (patch.active !== undefined) push('active = ?', patch.active);
      if (patch.pending !== undefined) push('pending = ?::jsonb', patch.pending === null ? null : JSON.stringify(patch.pending));
      if (sets.length === 0) return;
      await pool.query(`update ${subs} set ${sets.join(', ')} where id = $1`, values);
    },

    async deadLetter(letter) {
      await pool.query(
        `insert into ${dead} (subscription_id, seq, kind, attempts, last_error, at)
         values ($1, $2, $3, $4, $5, $6)`,
        [letter.subscriptionId, letter.seq, letter.kind, letter.attempts, letter.lastError, letter.at],
      );
    },

    async deadLetters(subscriptionId) {
      const result = await pool.query(
        `select subscription_id, seq, kind, attempts, last_error, at from ${dead} where subscription_id = $1 order by at desc`,
        [subscriptionId],
      );
      return (result.rows as unknown as {
        subscription_id: string;
        seq: string | number;
        kind: DeadLetter['kind'];
        attempts: number;
        last_error: string;
        at: Date | string;
      }[]).map((row) => ({
        subscriptionId: row.subscription_id,
        seq: Number(row.seq),
        kind: row.kind,
        attempts: Number(row.attempts),
        lastError: row.last_error,
        at: row.at instanceof Date ? row.at.toISOString() : String(row.at),
      }));
    },
  };
}
