/**
 * The event log in Postgres. Hold a transaction-scoped lock before reserving sequence numbers
 * so a reader never advances past a lower, still-uncommitted event.
 */

import type { EventRecord, NewEventRecord } from '../../domain/events.ts';
import type { PgLike } from './index.ts';
import { DEFAULT_NAMES, pgNames, type PgNames, type PgSchemaOption } from './names.ts';
import type { EventLog } from '../../ports/index.ts';

export const eventsSchemaSql = (names: PgNames = DEFAULT_NAMES): string => `${names.createSchema}
create table if not exists ${names.qualify('artifact_events')} (
  seq          bigserial primary key,
  artifact_id  text not null,
  type         text not null,
  payload      jsonb not null,
  at           timestamptz not null
);
create index if not exists artifact_events_artifact_seq on ${names.qualify('artifact_events')} (artifact_id, seq);
`;

export const EVENTS_SCHEMA_SQL = eventsSchemaSql();

type Row = { seq: string | number; artifact_id: string; type: string; payload: unknown; at: Date | string };

const toRecord = (row: Row): EventRecord => ({
  seq: Number(row.seq),
  artifactId: row.artifact_id,
  event: row.payload as EventRecord['event'],
  at: row.at instanceof Date ? row.at.toISOString() : String(row.at),
});

export function createPostgresEventLog(pool: PgLike, options?: PgSchemaOption): EventLog {
  const names = pgNames(options);
  const table = names.qualify('artifact_events');
  // The lock key is the table's oid, so two schemas holding their own logs never contend. The regclass
  // literal is qualified and quoted, which makes it independent of search_path.
  const regclass = `'${table}'::regclass::integer`;
  return {
    async append(incoming: readonly NewEventRecord[]) {
      if (!incoming.length) return [];
      // Bind the encoded batch as text so drivers do not JSON-encode it a second time.
      const result = await pool.query(
        `with locked as materialized (
           select pg_advisory_xact_lock(1095914565, ${regclass})
         ), inserted as (
           insert into ${table} (artifact_id, type, payload, at)
           select record->>'artifactId', record->'event'->>'type', record->'event', (record->>'at')::timestamptz
           from locked cross join jsonb_array_elements($1::text::jsonb) with ordinality as batch(record, position)
           order by position
           returning seq
         ) select seq from inserted order by seq`,
        [JSON.stringify(incoming)],
      );
      return result.rows.map(row => Number(row.seq));
    },

    async sinceAll(after, limit) {
      const result = await pool.query(
        `select seq, artifact_id, type, payload, at from ${table} where seq > $1 order by seq limit $2`,
        [after, limit],
      );
      return (result.rows as unknown as Row[]).map(toRecord);
    },

    async since(artifactId, after, limit) {
      const result = await pool.query(
        `select seq, artifact_id, type, payload, at from ${table}
          where artifact_id = $1 and seq > $2 order by seq limit $3`,
        [artifactId, after, limit],
      );
      return (result.rows as unknown as Row[]).map(toRecord);
    },
  };
}
