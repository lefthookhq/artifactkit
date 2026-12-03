---
"@artifactkitdev/core": minor
---

Activity cursor: every mutation is recorded with a global sequence, and
`GET /api/artifacts/{id}/events?after=<seq>` reads from it — long-polling with `wait`, no websocket.
Memory, filesystem and Postgres logs; telemetry is a downstream side channel that cannot fail a
publish.
