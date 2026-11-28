/**
 * The event log in Postgres. A `bigserial` gives the global ordering for free, and the insert returns
 * it, so two concurrent publishes cannot be assigned the same cursor.
 */

import type { EventRecord, NewEventRecord } from '../../domain/events.ts';
import type { PgLike } from './index.ts';
import type { EventLog } from '../../ports/index.ts';

export const EVENTS_SCHEMA_SQL = `
create table if not exists artifact_events (
  seq          bigserial primary key,
  artifact_id  text not null,
  type         text not null,
  payload      jsonb not null,
  at           timestamptz not null
);
create index if not exists artifact_events_artifact_seq on artifact_events (artifact_id, seq);
`;

type Row = { seq: string | number; artifact_id: string; type: string; payload: unknown; at: Date | string };

const toRecord = (row: Row): EventRecord => ({
  seq: Number(row.seq),
  artifactId: row.artifact_id,
  event: row.payload as EventRecord['event'],
  at: row.at instanceof Date ? row.at.toISOString() : String(row.at),
});

export function createPostgresEventLog(pool: PgLike): EventLog {
  return {
    async append(incoming: readonly NewEventRecord[]) {
      const assigned: number[] = [];
      for (const record of incoming) {
        const result = await pool.query(
          `insert into artifact_events (artifact_id, type, payload, at)
           values ($1, $2, $3::jsonb, $4) returning seq`,
          [record.artifactId, (record.event as { type: string }).type, JSON.stringify(record.event), record.at],
        );
        assigned.push(Number((result.rows[0] as { seq: string | number }).seq));
      }
      return assigned;
    },

    async sinceAll(after, limit) {
      const result = await pool.query(
        'select seq, artifact_id, type, payload, at from artifact_events where seq > $1 order by seq limit $2',
        [after, limit],
      );
      return (result.rows as unknown as Row[]).map(toRecord);
    },

    async since(artifactId, after, limit) {
      const result = await pool.query(
        `select seq, artifact_id, type, payload, at from artifact_events
          where artifact_id = $1 and seq > $2 order by seq limit $3`,
        [artifactId, after, limit],
      );
      return (result.rows as unknown as Row[]).map(toRecord);
    },
  };
}
