---
"@artifactkitdev/core": patch
---

Fewer store reads, which matters most on hosts that bill for database egress. The state and comment routes, and the `artifact_state_*` tools, now check the owner from metadata instead of downloading the page's HTML first. The chrome's activity watcher (`createActivityWatcher`, used by `mountCapabilities` and the comment client) stops polling while the page is hidden and catches up from its cursor when it is visible again; pass `visibility` to decide that yourself. A page's own `db` write now asks for activity at once, so a live view no longer waits for the next poll and a host can raise `pollMs` without its own edits lagging.
