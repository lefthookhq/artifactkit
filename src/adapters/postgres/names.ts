/**
 * Where the Postgres adapter's objects live. With no schema every name is unqualified, exactly as it has
 * always been (they resolve through the connection's search path). With a schema every table, index
 * target, function and `regclass` literal is qualified, so the adapter never depends on `search_path`
 * and cannot touch a same-named table elsewhere in the database.
 */

import { assertSchemaName, quoteIdentifier } from '../sql/identifier.ts';

export interface PgSchemaOption {
  /**
   * Put every table and function in this schema instead of the connection's search path. Lowercase letters,
   * digits and underscores, at most 63 characters. The adapter's SQL (`adapter.schema`) creates it.
   */
  readonly schema?: string | undefined;
}

export interface PgNames {
  /** The validated schema name, or null for the default (unqualified) layout. */
  readonly schema: string | null;
  /** A table or function name, qualified when a schema is set. */
  qualify(name: string): string;
  /** `create schema if not exists ...` when a schema is set, otherwise an empty string. */
  readonly createSchema: string;
}

export const DEFAULT_NAMES: PgNames = { schema: null, qualify: (name) => name, createSchema: '' };

export function pgNames(options?: PgSchemaOption): PgNames {
  if (options === undefined || options.schema === undefined) return DEFAULT_NAMES;
  const schema = assertSchemaName(options.schema);
  const quoted = quoteIdentifier(schema);
  return {
    schema,
    qualify: (name) => `${quoted}.${name}`,
    createSchema: `create schema if not exists ${quoted};\n`,
  };
}
