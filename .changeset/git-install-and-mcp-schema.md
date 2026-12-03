---
"@artifactkitdev/core": minor
---

New `artifactkit/adapters/supabase`: store, bodies and comments over the Supabase Data API with an
injected service-role client and narrow, service_role-only RPCs (atomic expected-version writes, bodies
committed with metadata). Installing from git now builds `dist/` (`prepare` script), and
`registerArtifactTools` gains `schemaAdapter` (McpServer needs Zod, not JSON Schema) and `only`.

The optional `ArtifactStore.putWithBodies` commit keeps concurrent Supabase updates paired with their
operation-owned HTML; metadata-only writes cannot flush staged content, and reads expose committed bodies only.

Unsharing now persists the cleared share token, allowing a subsequent ordinary share to mint a working link.
