---
"@artifactkitdev/core": patch
---

Close two server-side authorization gaps in the capability runtime.

- `storage` (the built-in capability, also reached by the legacy `artifactkit.storage` channel) let any principal who could use it write or delete SHARED state. Setting or deleting a shared key now needs the `admin` level (the editor role) or above, as ADR 0006 and `docs/collaboration.md` already said; `as_level` narrows it like every other check. Personal state, and reading or listing shared state, are unchanged.
- `comments.reply` and `comments.resolve` accepted any thread id, so the right to comment on one artifact reached the threads of another. A thread of a different artifact is now the same `not_found` as one that does not exist.
- `artifact.publish` re-asserts the `admin` level inside the module instead of relying only on the service gate in front of it.
