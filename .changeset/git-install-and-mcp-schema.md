---
"artifactkit": minor
---

New `artifactkit/adapters/supabase`: store, bodies and comments over the Supabase Data API with an
injected service-role client and narrow, service_role-only RPCs (atomic expected-version writes, bodies
committed with metadata). Installing from git now builds `dist/` (`prepare` script), and
`registerArtifactTools` gains `schemaAdapter` (McpServer needs Zod, not JSON Schema) and `only`.
