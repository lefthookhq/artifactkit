---
"artifactkit": patch
---

Installing from git now builds `dist/` (`prepare` script), so `npm i github:lefthookhq/artifactkit#<sha>`
works. `registerArtifactTools` gains `schemaAdapter` (McpServer needs Zod, not JSON Schema) and `only`.
