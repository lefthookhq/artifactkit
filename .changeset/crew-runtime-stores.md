---
"@artifactkitdev/core": minor
---

Native Postgres and Supabase stores for the capability runtime (ADR 0005, step 5): `GrantStore` and
`DocStore` (`adapter.grants`, `adapter.docs`) with SQL where/order/limit/cursor pushdown, atomic batches and
conditional writes, and the artifact store now keeps a page's runtime `capabilities` and `contract`, so
publishing a declaration is no longer refused there. The schema is additive and idempotent; run `adapter.schema`
(Postgres) or `SUPABASE_SCHEMA_SQL` before deploying, see `docs/native-stores.md` for order, upgrade and rollback.
`DocStore` gains an optional `countIn`.
