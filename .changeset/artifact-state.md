---
"@artifactkitdev/core": minor
---

Artifact state: a `window.storage`-style key-value store a published page can use without network
access, written by the viewer chrome over `postMessage` and served from `/api/artifacts/{id}/state`.
Memory and Postgres adapters (with compare-and-set), Cloudflare KV without it, and the caps —
256 KB a value, 20 MB an artifact — enforced in one place.
