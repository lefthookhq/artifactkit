---
'@artifactkitdev/core': minor
---

Add an optional `expiresAt` to named-email access grants (ADR 0017). It is an ISO 8601 date-time with a timezone,
stored in UTC. A grant whose time has been reached grants nothing: role resolution, the emailed-code and invite
routes, access requests and the grant projection all treat it as if it had been removed. Absent means no expiry, so
existing settings and callers behave exactly as before. `levelFor` and `accessFor` take an optional `now`; without
one an expiring grant counts as expired. `withEmailGrant` accepts an optional `expiresAt`, and `grantStoreOverAccess`
accepts an optional clock.
