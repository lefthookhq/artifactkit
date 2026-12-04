---
"@artifactkitdev/core": minor
---

Capability runtime, Tier 3: `room`, `sample`, `mcp` and `dictation` are served (ADR 0005 §7, claude-0.2.75).
`room` is realtime moments and presence over a long-polled `RoomHub` (in-process adapter), with topic sends
gated by the viewer's current level; `sample` streams a model answer with page-supplied tools through a
`Sampler` (Anthropic Messages adapter, host key, per-viewer consent, rate limits and the contract's cache);
`mcp` calls tools on host-registered servers through a `ToolGateway` (streamable-HTTP client) under the page's
manifest allowlist, with host-held credentials, so a page that declares it can never be public; `dictation` is
chrome-only with a pluggable recognizer. New adapter exports `adapters/room`, `adapters/anthropic`,
`adapters/mcp`. A capability whose port is not wired is not served and resolves `null`.
