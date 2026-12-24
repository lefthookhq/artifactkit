---
'@artifactkitdev/core': minor
---

Add `erasePerson(deps, { email })`, a host-side function that removes one person's address-keyed data across every
artifact: access-settings grants, email capability grants, verification codes, access requests, invites with their
attributed views, and leads. The ports that hold them gain an optional `removePerson(email)`, and
`Deps.personRemovalHooks` covers data the kit cannot see. The result reports counts, failed sweeps (`partial`), wired
stores that could not be swept (`skipped`) and data that is never erased, such as comments (`retained`). It is not
exposed over HTTP, MCP or the CLI. Postgres and Supabase hosts must re-run the idempotent schema, which adds
`artifactkit_grant_remove_person` and, on Supabase, `artifactkit_access_remove_person` and a `removePerson`
operation in `artifactkit_leads`. See "Erasing one person" in docs/hosting.md.
