---
"@artifactkitdev/core": patch
---

Capability runtime review fixes, round 4. The `room` chrome provider keeps its poll cursor across a transient
poll failure (it rewound to 0 and re-delivered what the page already had); the cursor resets only when the hub
no longer knows the peer or the label changed. The SVG sanitiser declares `xmlns:xlink` on the root whenever any
retained descendant uses an `xlink:` attribute (a `<use xlink:href>` otherwise came out as invalid XML). The
Anthropic sampler treats a stream that closes cleanly before `message_stop` as an interrupted answer
(`upstream_error` with the partial text) instead of a successful, cacheable one, and reads a final SSE frame that
has no trailing blank line. `db` watches also re-read on `artifact.updated` and `artifact.published`, so a rules
change that makes a path private is reported instead of leaving a stale snapshot.
