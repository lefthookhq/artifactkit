---
"@artifactkitdev/core": minor
---

Capability runtime, Tier 2 (ADR 0007): `assets` and `files`. `assets` stores images, SVG (sanitised through a
strict allowlist on upload), video, PDF, fonts and text files for an artifact (20 MiB, CSS/JS 16 MiB, SVG 2 MiB,
per-artifact quota with `usage`), writer-only, served at `/_blob/<id>` with `nosniff`, a sandboxing CSP and
SVG-as-image-only, behind a new `AssetStore` port (memory and filesystem adapters). `files` gives a page
read-only `list`/`read`/`download` of a host-registered source as the viewer, behind a new `FileSource` port and
a `FileAuthorizer` (local directory with a symlink-safe jail, git at a ref, memory), with `asSampleTools()`;
an unauthorised viewer gets `not_found`, never a prompt. A page that declares `assets`, `files`, `mcp` or
`sample` can no longer be shared by public link. View tokens now verify their prefix.
