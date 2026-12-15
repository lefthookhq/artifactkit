/**
 * Identifier handling for the SQL adapters. A schema name is the only identifier a host can choose, and
 * it ends up inside SQL text (an identifier cannot be a bind parameter), so it is validated against a
 * deliberately narrow alphabet and then quoted. Anything outside the alphabet is refused rather than escaped.
 */

/** Postgres truncates identifiers at 63 bytes; refuse instead of silently colliding after truncation. */
export const MAX_IDENTIFIER_LENGTH = 63;

const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/;

/**
 * Throws unless `name` is a schema name the adapter is willing to put in SQL: lowercase letters, digits
 * and underscores, starting with a letter or underscore, at most 63 characters. The `pg_` prefix and
 * `information_schema` are reserved by Postgres and refused. Returns the name for chaining.
 */
export function assertSchemaName(name: unknown): string {
  if (typeof name !== 'string') throw new TypeError('The Postgres schema name must be a string');
  if (name.length === 0) throw new TypeError('The Postgres schema name must not be empty');
  if (name.length > MAX_IDENTIFIER_LENGTH) {
    throw new TypeError(`The Postgres schema name must be at most ${MAX_IDENTIFIER_LENGTH} characters`);
  }
  if (!SCHEMA_NAME.test(name)) {
    throw new TypeError(
      'The Postgres schema name may contain only lowercase letters, digits and underscores, and must not start with a digit',
    );
  }
  if (name.startsWith('pg_') || name === 'information_schema') {
    throw new TypeError(`The Postgres schema name "${name}" is reserved by Postgres`);
  }
  return name;
}

/** Double-quote an identifier that has already passed `assertSchemaName`. */
export const quoteIdentifier = (name: string): string => `"${assertSchemaName(name)}"`;
