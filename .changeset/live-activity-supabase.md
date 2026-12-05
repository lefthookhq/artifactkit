---
"@artifactkitdev/core": minor
---

Add a durable activity cursor to Supabase-backed hosts. Viewers receive document and comment updates across server instances, and pages can check `db.live` to offer manual refresh on hosts without a cursor. Apply the updated Supabase adapter schema before enabling live updates.
