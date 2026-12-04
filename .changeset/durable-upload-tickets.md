---
'@artifactkitdev/core': patch
---

Add a shared upload-ticket ledger to the Postgres and Supabase adapters (`adapter.tickets`). One-time upload tickets now work on serverless and multi-instance hosts: `take` is a single atomic `DELETE ... RETURNING`, `put` admits one mint at a time and sweeps expired rows without a cron. Additive migration: `UPLOAD_TICKET_SCHEMA_SQL` (Postgres) and `SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL` (Supabase, new `artifactkit_upload_ticket` RPC, RLS on); `artifactkit_schema_version()` is unchanged.
