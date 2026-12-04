---
"@artifactkitdev/core": minor
---

Capability runtime (ADR 0007, steps 1-3): a page written for Claude's published-artifact runtime
(`claude.use('db' | 'user' | 'artifact' | 'comments' | 'permissions' | 'downloads')`) runs on artifactkit.
Publishers declare `capabilities` and a `contract` pin (omit keeps, `{}` clears, non-empty is the full set;
unknown names and bad config are refused with a reason). Access is graded `view` < `interact` < `admin` < `owner`
through new `GrantStore` and `PrincipalDirectory` ports, and a new `DocStore` port backs `db` (documents,
queries, rules, live snapshots driven by `artifact.data.changed`). Every capability rides one postMessage
channel (`artifactkit.cap`) through the viewer chrome; `artifactkit.storage` stays as an alias. New REST
`/api/artifacts/{id}/cap` and `/data`, and an `artifact_data` MCP tool. Single-owner deployments are unchanged
by default. Postgres and Supabase refuse capability declarations until their native adapters land.
