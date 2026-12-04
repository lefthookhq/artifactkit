---
"@artifactkitdev/core": minor
---

Collaboration roles now map onto capability levels (ADR 0006). New `contributor` role (level `interact`) between
`commenter` and `editor`: signed in, may write where a page's `db` rules allow, may not republish. `domain/access` gains
`levelFor` (returns `{ level, comment }`), `levelOfRole`, `readAccess` and `ACCESS_ROLES`; `accessFor` keeps its four booleans
and is derived from `levelFor`. The capability service resolves level and the new `comment` permission from an artifact's
access settings when it has them (link role capped at `view` for visitors without a verified email; highest of link and
email grant wins), otherwise as before. `comments.create|reply|resolve` need `comment`; `user.can('comment')` and the `/cap`
manifest's `comment` report it. New `grantStoreOverAccess` (`artifactkit/adapters/grants`) projects the settings as a
`GrantStore` read model. `setAccessSettings` refuses a link role above `viewer` when the deployment cannot identify
visitors (wire a `PrincipalDirectory` or set `Deps.verifiesVisitors`), and `getAccessSettings` returns
`canIdentifyVisitors`. No SQL migration: `contributor` is a new value in an existing jsonb document. Before rolling back to a
build without it, set any `contributor` grant back to `commenter`. The capability-runtime ADR is renumbered 0007.
