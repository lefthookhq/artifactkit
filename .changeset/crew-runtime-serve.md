---
"@artifactkitdev/core": minor
---

Serving and publishing for the capability runtime: the serving handler installs the `claude.use` shim into pages that
declare capabilities (a build-time, self-contained script; pages that declare none are unchanged and the CSP is
unchanged), `mountCapabilities` mounts the viewer-side broker in one call, `normalizeFragment` and a `normalize`
option wrap an HTML fragment into the complete document the contract requires, and the CLI gains
`publish`/`update` options (`--normalize`, `--capabilities`, `--contract`, `--expected-version`, `--upload`).
New `artifact_upload_url` MCP tool and `POST /api/uploads` mint one-time upload tickets; `PUT
/api/artifacts/{id|new}/upload/{ticket}` accepts the page without it passing through an agent's context.
