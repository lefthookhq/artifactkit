---
'@artifactkitdev/core': minor
---

Search across every version you own: the `artifact_search` MCP tool and `GET /api/artifacts/search`.

Loose text is the default — every whitespace-separated term must appear, case-insensitively — with
`mode: "regex"` as an explicit opt-in. One result per matching version with a plain-text snippet, and
hard bounds (50 artifacts, 200 versions, 4 MB of HTML, 50 matches) reported through `scanned.truncated`.
Additive: no existing tool, argument or response shape changed.
