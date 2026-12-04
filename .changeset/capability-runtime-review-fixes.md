---
"@artifactkitdev/core": patch
---

Capability runtime review fixes. `db` writes commit against the version they read and retry on a lost race
(bounded; a pinned write still conflicts), so parallel writers no longer lose a merge or reuse a version; a store
without compare-and-set is serialised with the runtime lock (`createDbService({ lock })`). A `db` query cursor is the
last row's sort tuple (`{ id, value }` or `{ id, missing: true }`) and resumes strictly after it, so deleting or
editing the cursor's document, or ties on the ordered value, no longer repeat or skip rows; a native `DocStore.query`
must start strictly after that tuple. File-listing cursors are UTF-8 safe. The viewer chrome (`mountCapabilities`)
polls the new `GET /api/artifacts/{id}/cap/events` with the viewer's own credential (events limited to what that
viewer may see), reports a refused poll through `onActivityError` and `activity.state()`, wraps `assets`, `mcp` and
`room` in their converting providers, and advertises chrome-only capabilities (`downloads`, `dictation`, `sample`)
only when a provider was supplied.
