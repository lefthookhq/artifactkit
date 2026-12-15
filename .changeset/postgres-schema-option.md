---
"@artifactkitdev/core": minor
---

Add a `schema` option to the Postgres adapter: `createPostgresAdapter(pool, { schema: 'artifactkit' })` puts every table, index and function in a schema of its own, so the adapter can share a database with tables that already use its names. The schema name is validated and quoted; with no option the SQL is unchanged. `postgresSchemaSql({ schema })` renders the migration for a host's own tooling, the sub-stores accept `{ schema }`, and the docs cover pooled (transaction-mode) connections.
