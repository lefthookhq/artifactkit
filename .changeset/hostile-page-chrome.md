---
"@artifactkitdev/core": patch
---

Viewer chrome: an artifact page can no longer reach what it was not given. `createCapabilityHost` now enforces the
manifest on every request (a capability absent from it is refused with `not_granted`, with no provider call, and
lookups ignore `Object.prototype`), accepts only the operations a page's own namespace defines (`PAGE_OPS`; `ops`
extends it for a custom capability), and refuses cyclic, over-deep or over-large arguments. `mountCapabilities`
registers a chrome-supplied provider only when the server's manifest lists it for the viewer, so a guest cannot
start member-only dictation. A page can no longer send `permissions.record` to fabricate a consent (the chrome's own
dialog writes it), overlapping `permissions.request` calls ask once, `artifact.publish` never takes the page's
`loadedVersion`, and the comments provider validates what it hands to the shell's UI. Subscriptions: a provider that
refuses synchronously frees its slot and answers, a reused subscription id is refused instead of orphaning the first
stream, and `unsubscribe` is scoped to its capability. `mcp` cache identities cannot collide through crafted server or
tool names. A `db` batch's artifact-wide document cap counts net growth, so deleting one document to create another
at the limit is allowed.
