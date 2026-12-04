/**
 * The upload-ticket ledger in Postgres (ADR 0007 section 8): the shared one a multi-instance deployment needs.
 *
 * `take` is a single `DELETE ... RETURNING`, so two requests racing for one ticket cannot both get the
 * row: the second delete finds nothing (Postgres re-evaluates the predicate once the first commits).
 * An expired ticket is deleted by `take` too and reported as absent. There is no cron: `put` sweeps a
 * bounded batch of expired rows each time it runs, so the table cannot grow without bound.
 */

import { quotaExceeded } from '../../domain/errors.ts';
import type { UploadTicketLedger, UploadTicketRecord } from '../../ports/upload-ticket.ts';
import type { PgLike } from './index.ts';

export const UPLOAD_TICKET_SCHEMA_SQL = `
create table if not exists artifact_upload_ticket (
  id          text primary key,
  scope       text not null,
  operation   text not null check (operation in ('publish', 'update')),
  owner       text not null,
  expires_at  bigint not null,
  max_bytes   integer not null,
  params      jsonb not null default '{}'::jsonb
);
create index if not exists artifact_upload_ticket_expires on artifact_upload_ticket (expires_at);
`;

/** Outstanding tickets are short-lived; this only stops a loop minting them without bound (as the memory ledger does). */
export const MAX_OUTSTANDING_TICKETS = 10_000;
/** Expired rows removed per `put`: enough to keep up with minting, small enough to stay one cheap statement. */
const SWEEP_BATCH = 500;

type Row = {
  id: string;
  scope: string;
  operation: string;
  owner: string;
  expires_at: string | number;
  max_bytes: number;
  params: Record<string, unknown> | string;
};

const toRecord = (row: Row): UploadTicketRecord => ({
  id: row.id,
  scope: row.scope,
  operation: row.operation === 'update' ? 'update' : 'publish',
  owner: row.owner,
  expiresAt: Number(row.expires_at),
  maxBytes: Number(row.max_bytes),
  params: typeof row.params === 'string' ? (JSON.parse(row.params) as Record<string, unknown>) : row.params,
});

export function createPostgresTicketLedger(pool: PgLike): UploadTicketLedger {
  return {
    capabilities: { atomicTake: true },
    async put(record) {
      const now = Math.floor(Date.now() / 1000);
      await pool.query(
        `delete from artifact_upload_ticket where id in (select id from artifact_upload_ticket where expires_at < $1 limit ${SWEEP_BATCH})`,
        [now],
      );
      const live = await pool.query('select count(*) as n from artifact_upload_ticket where expires_at >= $1', [now]);
      if (Number((live.rows[0] as { n: string | number }).n) >= MAX_OUTSTANDING_TICKETS) {
        throw quotaExceeded('Too many outstanding upload tickets; use or wait out some');
      }
      await pool.query(
        `insert into artifact_upload_ticket (id, scope, operation, owner, expires_at, max_bytes, params)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb)
         on conflict (id) do update
           set scope = excluded.scope, operation = excluded.operation, owner = excluded.owner,
               expires_at = excluded.expires_at, max_bytes = excluded.max_bytes, params = excluded.params`,
        [record.id, record.scope, record.operation, record.owner, record.expiresAt, record.maxBytes, JSON.stringify(record.params)],
      );
    },
    async take(id, nowSeconds) {
      const result = await pool.query(
        'delete from artifact_upload_ticket where id = $1 returning id, scope, operation, owner, expires_at, max_bytes, params',
        [id],
      );
      const row = result.rows[0] as Row | undefined;
      if (!row) return null;
      const record = toRecord(row);
      return record.expiresAt >= nowSeconds ? record : null;
    },
  };
}
