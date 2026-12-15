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
import { DEFAULT_NAMES, pgNames, type PgNames, type PgSchemaOption } from './names.ts';

export const uploadTicketSchemaSql = (names: PgNames = DEFAULT_NAMES): string => {
  const table = names.qualify('artifact_upload_ticket');
  return `${names.createSchema}
create table if not exists ${table} (
  id          text primary key,
  scope       text not null,
  operation   text not null check (operation in ('publish', 'update')),
  owner       text not null,
  expires_at  bigint not null,
  max_bytes   integer not null,
  params      jsonb not null default '{}'::jsonb
);
create index if not exists artifact_upload_ticket_expires on ${table} (expires_at);

-- Admission and insert in one transaction under an advisory lock, so two racing mints cannot both pass the
-- 10,000 guard. Returns false when full. Sweeps a bounded batch of expired rows first (no cron).
create or replace function ${names.qualify('artifact_upload_ticket_put')}(p_record jsonb, p_now bigint)
returns boolean language plpgsql as $fn$
declare v_live bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended('artifact_upload_ticket', 0));
  delete from ${table} where id in (select id from ${table} where expires_at < p_now limit 500);
  select count(*) into v_live from ${table} where expires_at >= p_now;
  if v_live >= 10000 then return false; end if;
  insert into ${table} (id, scope, operation, owner, expires_at, max_bytes, params)
  values (p_record->>'id', p_record->>'scope', p_record->>'operation', p_record->>'owner', (p_record->>'expiresAt')::bigint, (p_record->>'maxBytes')::integer, coalesce(p_record->'params', '{}'::jsonb))
  on conflict (id) do update
    set scope = excluded.scope, operation = excluded.operation, owner = excluded.owner,
        expires_at = excluded.expires_at, max_bytes = excluded.max_bytes, params = excluded.params;
  return true;
end $fn$;
`;
};

export const UPLOAD_TICKET_SCHEMA_SQL = uploadTicketSchemaSql();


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

export function createPostgresTicketLedger(pool: PgLike, options?: PgSchemaOption): UploadTicketLedger {
  const names = pgNames(options);
  const table = names.qualify('artifact_upload_ticket');
  const put = names.qualify('artifact_upload_ticket_put');
  return {
    capabilities: { atomicTake: true },
    async put(record) {
      const result = await pool.query(`select ${put}($1::jsonb, $2) as ok`, [JSON.stringify(record), Math.floor(Date.now() / 1000)]);
      if ((result.rows[0] as { ok: boolean }).ok !== true) throw quotaExceeded('Too many outstanding upload tickets; use or wait out some');
    },
    async take(id, nowSeconds) {
      const result = await pool.query(
        `delete from ${table} where id = $1 returning id, scope, operation, owner, expires_at, max_bytes, params`,
        [id],
      );
      const row = result.rows[0] as Row | undefined;
      if (!row) return null;
      const record = toRecord(row);
      return record.expiresAt >= nowSeconds ? record : null;
    },
  };
}
