/**
 * Artifact state in Postgres. The strong one: `putIfRev` is a single conditional UPDATE, so two tabs
 * editing the same key cannot both win — the same guarantee the artifact rows get from their version.
 */

import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import type { StateEntry, StateSummary } from '../../domain/state/state.ts';
import type { PgLike } from './index.ts';
import { DEFAULT_NAMES, pgNames, type PgNames, type PgSchemaOption } from './names.ts';
import type { StateStore } from '../../ports/index.ts';

export const stateSchemaSql = (names: PgNames = DEFAULT_NAMES): string => `${names.createSchema}
create table if not exists ${names.qualify('artifact_state')} (
  artifact_id  text not null,
  scope        text not null,
  key          text not null,
  value        text not null,
  rev          integer not null,
  bytes        integer not null,
  updated_at   timestamptz not null,
  primary key (artifact_id, scope, key)
);
create index if not exists artifact_state_artifact on ${names.qualify('artifact_state')} (artifact_id);
`;

export const STATE_SCHEMA_SQL = stateSchemaSql();

type Row = {
  artifact_id: string;
  scope: string;
  key: string;
  value: string;
  rev: number;
  bytes: number;
  updated_at: Date | string;
};

const toEntry = (row: Row): StateEntry => ({
  artifactId: row.artifact_id,
  scope: row.scope,
  key: row.key,
  value: row.value,
  rev: Number(row.rev),
  bytes: Number(row.bytes),
  updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
});

/** `like` with a user prefix needs its wildcards escaped, or a key containing `%` lists everything. */
const escapeLike = (prefix: string) => prefix.replace(/[\\%_]/g, (char) => `\\${char}`);

export function createPostgresStateStore(pool: PgLike, options?: PgSchemaOption): StateStore {
  const table = pgNames(options).qualify('artifact_state');
  return {
    async get(artifactId: ArtifactId, scope, key) {
      const result = await pool.query(
        `select artifact_id, scope, key, value, rev, bytes, updated_at from ${table} where artifact_id = $1 and scope = $2 and key = $3`,
        [artifactId, scope, key],
      );
      const row = result.rows[0] as Row | undefined;
      return row ? toEntry(row) : null;
    },

    async put(entry) {
      // The rev is bumped by the statement itself (row-locked on conflict), so the row returned is
      // exactly what this writer committed, whatever else was writing the key.
      const result = await pool.query(
        `insert into ${table} (artifact_id, scope, key, value, rev, bytes, updated_at)
         values ($1, $2, $3, $4, 1, $5, $6)
         on conflict (artifact_id, scope, key) do update
           set value = excluded.value, rev = ${table}.rev + 1, bytes = excluded.bytes, updated_at = excluded.updated_at
         returning artifact_id, scope, key, value, rev, bytes, updated_at`,
        [entry.artifactId, entry.scope, entry.key, entry.value, entry.bytes, entry.updatedAt],
      );
      return toEntry(result.rows[0] as Row);
    },

    async putIfRev(entry, expectRev) {
      if (expectRev === null) {
        // Create-only: a second creator's insert is a no-op and the caller learns it lost.
        const created = await pool.query(
          `insert into ${table} (artifact_id, scope, key, value, rev, bytes, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7)
           on conflict (artifact_id, scope, key) do nothing`,
          [entry.artifactId, entry.scope, entry.key, entry.value, entry.rev, entry.bytes, entry.updatedAt],
        );
        return (created.rowCount ?? 0) === 1;
      }
      const updated = await pool.query(
        `update ${table} set value = $4, rev = $5, bytes = $6, updated_at = $7
          where artifact_id = $1 and scope = $2 and key = $3 and rev = $8`,
        [entry.artifactId, entry.scope, entry.key, entry.value, entry.rev, entry.bytes, entry.updatedAt, expectRev],
      );
      return (updated.rowCount ?? 0) === 1;
    },

    async remove(artifactId, scope, key) {
      const result = await pool.query(`delete from ${table} where artifact_id = $1 and scope = $2 and key = $3`, [
        artifactId,
        scope,
        key,
      ]);
      return (result.rowCount ?? 0) > 0;
    },

    async removeArtifact(artifactId: ArtifactId) {
      const result = await pool.query(`delete from ${table} where artifact_id = $1`, [artifactId]);
      return result.rowCount ?? 0;
    },

    async list(artifactId: ArtifactId, scope, prefix): Promise<StateSummary[]> {
      const result = await pool.query(
        `select key, rev, bytes, updated_at from ${table}
          where artifact_id = $1 and scope = $2 and key like $3 escape '\\'
          order by key`,
        [artifactId, scope, `${escapeLike(prefix)}%`],
      );
      return (result.rows as unknown as Omit<Row, 'artifact_id' | 'scope' | 'value'>[]).map((row) => ({
        key: row.key,
        rev: Number(row.rev),
        bytes: Number(row.bytes),
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      }));
    },

    async usage(artifactId: ArtifactId) {
      const result = await pool.query(`select coalesce(sum(bytes), 0) as total from ${table} where artifact_id = $1`, [
        artifactId,
      ]);
      return Number((result.rows[0] as { total: string | number } | undefined)?.total ?? 0);
    },
  };
}
