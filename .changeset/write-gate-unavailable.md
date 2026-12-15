---
"@artifactkitdev/core": minor
---

Add a write gate and the `unavailable` error (ADR 0011, 3/6). A host can pass `deps.writeGate` (`{ check({ op, principal? }) }`, returning `{ open: true }` or `{ open: false, message, retryAfterSeconds? }`) to pause every mutation while reads keep working, for maintenance or a storage migration. It is consulted per call by every mutating MCP tool, the stock REST handler's mutating routes, the capability and data write routes, and upload redemption (before the ticket is spent). Comment writes are gated only with `deps.gateComments: true`. A paused call fails with the new `unavailable` code: HTTP 503 with `Retry-After` (the gate's `retryAfterSeconds`, default 30) and `{ "error": "unavailable" }` from the MCP tools. Authentication always runs first, so an unauthenticated caller never learns the pause state. With no gate configured nothing changes.
