---
"@artifactkitdev/core": minor
---

Add a page policy port (`Deps.pages`). A host can plug in its own page validator (it receives the page and the limits, and a failing one refuses the page), decide whether fragments are wrapped by default, and return notes to the agent. Notes appear as `notes` (and `note`, when there is exactly one) on the results of `artifact_publish`, `artifact_update`, `POST /api/artifacts`, `PATCH /api/artifacts/{id}` and a redeemed upload ticket, only when there is something to say. The built-in normalizer reports `wrapped_fragment` when it wraps a fragment. Adds `updateArtifactDetailed`, which returns `{ meta, notes }`; `updateArtifact` still returns bare metadata. Defaults are unchanged.
