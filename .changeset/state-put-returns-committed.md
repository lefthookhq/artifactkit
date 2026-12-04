---
"@artifactkitdev/core": minor
---

Adapter authors: `StateStore.put` now returns the `StateEntry` it committed, and the store assigns
`rev` (previous rev + 1) atomically with the write; the `rev` on the argument is ignored.
`putIfRev` is unchanged. `StateService.write` returns that entry instead of re-reading, so concurrent
writers can no longer be handed each other's value or revision. Memory and filesystem serialise per
key in-process, Postgres and Supabase bump `rev` inside the write statement, and Cloudflare KV keeps
its documented last-write-wins limit. Redeploy the Supabase collaboration schema: `artifactkit_state`
now returns the committed row on a put.
