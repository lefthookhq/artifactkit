# ADR 0006 — Mapping collaboration access roles onto capability levels

**Status:** accepted and implemented on the runtime branch (see Implementation notes) · **Date:** 2026-12-04

## Context

Two access models are about to meet.

**Collaboration access (this branch, `domain/access`).** An artifact's owner stores one `AccessSettings`
document: a `linkRole` (`viewer`, `commenter`, `editor`, or `null` for named-email access), a list of
`grants` (`{email, role}`, at most 100, one per email), and three flags (`verifiedEmailComments`,
`requireVerifiedEmail`, `captureLeads`). `accessFor` turns `(owner, validLink, identity, settings)` into
four booleans: `view`, `comment`, `edit`, `manage`. Comment and edit need a **verified email**; `manage` is
the owner only. The settings are revisioned (`AccessStore.put(id, settings, expectRev)`).

**Capability levels (ADR 0007, on the runtime branch).** A reader holds one ordered level,
`view` < `interact` < `admin` < `owner`, and every capability declares the minimum level it needs. A share
link carries a level capped at `view` unless the owner raises it and the host can identify the visitor; an
anonymous visitor never gets `interact`. Grants are `(artifactId, subject, level)` with subject a principal
id, an email or `link`.

They overlap but do not line up. Collaboration has a role with no level (`commenter`: more than viewing, less
than writing) and no role for the level ADR 0007 calls `interact` (a signed-in contributor who may write
where a page's `db` rules allow). Reconciling by guesswork would either let a commenter write page data or
leave contributors with no way to be granted anything. This ADR fixes the mapping before either side moves.

## Decision

### 1. Levels stay the one ordered axis; comment is a permission, not a level

The runtime keeps exactly four levels. The collaboration model contributes **one new permission**,
`comment`, which is orthogonal to the level (a level answers "what may this reader change"; comment answers
"may this reader add to the conversation"). `can('comment')` is a permission name on the `user` capability,
in the same family as `can('edit')`.

### 2. The mapping

| collaboration role | level | `comment` permission | notes |
|---|---|---|---|
| (owner, always) | `owner` | yes | decided by `artifact.owner`, never by grants or settings |
| `editor` | `admin` | yes | may update HTML and shared state; may not manage settings, change ownership or delete (same as today's editor) |
| `contributor` (**new role**) | `interact` | yes | signed in, may write where a page's `db` rules allow; may not republish the page |
| `commenter` | `view` | yes | views and comments; nothing else |
| `viewer` | `view` | only if `verifiedEmailComments` is on and the reader has a verified email | today's behaviour, unchanged |

So **viewer = `view`**, **commenter = `view` plus `comment`**, **editor = `admin`**, and **contributor =
`interact`**. The role order for "which of two roles wins" is `viewer` < `commenter` < `contributor` <
`editor`, which is also the order of the levels they map to, with `commenter` sitting above `viewer` by the
comment permission alone.

`manage` (change access settings, rotate or revoke the link, transfer, delete) belongs to `owner` only. An
`admin` is not the owner; ADR 0007 amendment 5 already gives the aggregate a flag so an `admin` can update
without being the owner, and `manage` is deliberately not behind it.

### 3. The link role is a cap, and identity lowers it further

A link visitor's effective level is the **minimum** of the link's mapped level and a ceiling set by what the
host knows about the visitor:

| visitor | ceiling | comment permission |
|---|---|---|
| anonymous (no principal) | `view` | no |
| signed in, email **not** verified | `view` | no |
| signed in, email verified | the link's mapped level | per the table in section 2 |

Consequences, all deliberate:

- A link set to `editor` still gives an anonymous visitor only `view`. This is already true today (edit
  needs a verified email) and now follows from the cap rather than a special case.
- A link set to `contributor` or `editor` is meaningful only on a host that can verify email. A host with no
  `PrincipalDirectory` therefore cannot raise a link above `view`, and the settings API refuses to save a
  link role above `viewer` when the deployment cannot identify visitors (it reports why, in words an agent can
  act on), instead of saving a setting that silently does nothing.
- `requireVerifiedEmail` stays what it is: a gate that denies everything (level `none`, no `view`) to a
  visitor without a verified email.
- Raw `/s/<token>` requests for restricted or email-gated artifacts stay refused; those are served through
  the authenticated host viewer, as `docs/collaboration.md` already says.

### 4. Email grants are subject grants

A named-email grant `{email, role}` is the `Grant(subject = email, level = mapped(role))` of ADR 0007, with the
same verified-email requirement (an unverified claim of the address earns nothing). The `link` subject is the
link role, mapped by section 2 and capped by section 3. A principal-id subject, which ADR 0007 allows and the
collaboration model does not have, is a later addition and maps level for level with no `comment` flag change
(every level at or above `view` held through a principal grant carries `comment`, because a principal is by
definition identified).

Highest grant wins: the effective level is the maximum over the link's capped level and every grant the
identity matches, never a sum. `owner` short-circuits all of it.

### 5. `AccessSettings` is the source of truth; levels are derived

There is one stored document per artifact and it stays `AccessSettings` in `AccessStore`. `GrantStore` (ADR
0007) is **a read model projected from it**, not a second place to write:

- `levelFor({owner, validLink, identity, settings})` is a new pure function in `domain/access`, next to
  `accessFor`, returning `{level, comment}`. `accessFor` becomes a thin wrapper that derives its four
  booleans from it (`view = level >= view`, `edit = level >= admin`, `manage = level === owner`), so the
  two cannot disagree and every existing test of `accessFor` keeps passing unchanged.
- `GrantStore.list(artifactId)` returns the grants implied by the stored settings (link, then one per email).
  Its Supabase and in-memory adapters read from the existing access document; they do not own a table in
  this slice. A native `grants` table (ADR 0007 step 5) can replace the projection later without changing
  the port, because writes still go through `setAccessSettings` with its revision check.
- Writers of grants go through `setAccessSettings(settings, expectRev)`. There is no second write path, so
  there is no dual-write drift to reconcile.

### 6. Migration of stored settings is additive

- The only schema change is a **new accepted value** for `AccessRole`, `'contributor'`. Settings are stored as
  a `jsonb` document and `artifactkit_access` has no role check constraint, so **no SQL migration and no
  backfill** is needed. A row written before this change has `viewer`, `commenter` or `editor` only, all of
  which keep their meaning exactly as the table in section 2 states.
- `normaliseAccess` accepts the new value and rejects unknown ones as it does today; it never rewrites an
  existing role. Reading an old document yields the same capabilities as before the change (the existing
  `accessFor` tests are the regression suite, run against `levelFor` through the wrapper).
- No default changes: `DEFAULT_ACCESS` stays `linkRole: 'viewer'`, nothing granted, so deployments that
  never opened the settings keep viewer-only public links.
- **Rollback is safe.** An older build reading a document that contains `contributor` rejects it in
  `normaliseAccess`. Because that would turn a rolled-back deployment's settings unreadable, the rollback
  note in the changeset tells operators to set any `contributor` grant back to `commenter` first; the reader
  introduced by the reconcile step must treat an unknown stored role as `viewer` for **reads** (fail closed to the least
  privilege), while still refusing it on **writes**.

### 7. What must change in each place (the reconcile checklist)

- `domain/access`: add `contributor` to `AccessRole`, add `levelFor`, rebuild `accessFor` on it, extend
  `AccessCapabilities` with `level` and keep the four booleans. Ceiling logic of section 3 lives here and
  is unit-tested against the matrix (every role x every visitor kind).
- `application`: `getAccessSettings` additionally reports whether the deployment can identify visitors, and
  `setAccessSettings` refuses a link role above `viewer` when it cannot (section 3).
- Capability service (runtime branch): resolve the viewer's level through `levelFor`, not from a bare
  `owner/admin/view` guess; expose `comment` as `can('comment')`; `comments` capability needs the `comment`
  permission, with `composer_only` unchanged.
- `Artifact.update` with `editor` context (this branch's `editorAuthorized`): authorized exactly when the
  derived level is `admin` or higher, never for `interact`.
- **Host sharing UIs need a Contributor option.** A typical sharing modal offers the three collaboration roles
  (viewer, commenter, editor; this branch's `AccessRole`). It should add **Contributor** between Commenter and Editor, with the
  help text "Can use and add to the page (for example, tick items or add rows), but cannot change the page
  itself". It should also stop offering link roles above Viewer when the deployment has no verified identity,
  using the new `getAccessSettings` flag, and show Commenter as "View and comment". An application-queue
  page, which writes `db` documents as a signed-in non-owner, is the first user of Contributor.

## Alternatives considered

- **Make `commenter` its own level between `view` and `interact`.** Rejected: it would add a fifth rung to
  every capability's minimum-level table for one permission, and it still would not say what a commenter on a
  `db` rule of "interact and up write" may do. A permission keeps the level axis about writes.
- **Collapse `contributor` into `editor`.** Rejected: that gives a person who should only tick a checklist the
  power to republish the page. The two are different on purpose, and ADR 0007 already separates `interact`
  from `admin`.
- **Store both documents and sync.** Rejected for the drift this invites; one document with a derived read
  model has no state to reconcile.
- **Let an anonymous link carry `interact`.** Rejected for the reason ADR 0007 gives: a write needs a principal.

## Consequences

- The collaboration policy and the capability runtime share one mapping, written down and testable as a
  matrix, so the reconcile step has no judgement calls left.
- Existing deployments change nothing until an owner picks Contributor; stored documents need no migration.
- A host that cannot verify email can no longer save a link role above `viewer`. That is a behaviour change,
  but it only removes a setting that already had no effect.
- `GrantStore` is not a store in this slice; it is a view. If a deployment later needs grants not expressible
  as settings (per-principal grants with different expiries, say), that is a new ADR, not a quiet extension.

## Implementation notes (the reconcile step, 2026-12-04)

Everything in sections 1 to 7 is implemented as written, with these deliberate refinements:

- **`AccessCapabilities` did not grow a `level` key.** Section 7 said to extend it, but PR #20's own test compares
  `accessFor`'s result with `deepEqual` against the four booleans, and "every existing test keeps passing unchanged"
  won. `levelFor` returns `{ level, comment }` instead and `accessFor` is the thin wrapper. The test suite carries a
  verbatim copy of PR #20's `accessFor` and checks the two agree over the whole input space of the original roles.
- **Link and email grants still need the live share link** (`validLink`), as `accessFor` always demanded; the capability
  service passes the request's `viaLink`. A principal-id grant, which settings cannot express, counts without one.
- **`canIdentifyVisitors`** is true with a `PrincipalDirectory` **or** the new `Deps.verifiesVisitors: true`. Section 3
  names only the directory, but a host that verifies email itself and calls the use cases with `AccessIdentity` (the
  collaboration model) has no directory and would otherwise lose its commenter and editor links. Such a host sets the flag.
- **`GrantStore` as a read model** is `grantStoreOverAccess(access, inner?)`. Link and email grants are projected from the
  settings and refused on write; principal grants pass through to `inner` (the native `artifact_grant` table or any
  store), because settings cannot express them and the native stores already exist. While settings exist, a legacy
  email or link row in `inner` is ignored, so there is still one source of truth for those subjects.
- **`as_level` and `comment`.** Narrowing never raises the permission. A reader narrowed below their level keeps
  `comment` only when the narrowed level is `interact` or above (those roles all carry it); narrowed to `view` it is false,
  the least a person at that level can do.
- **No settings means no change.** An artifact without a stored settings document resolves level exactly as ADR 0007
  describes, and any signed-in reader who may view it may comment (the behaviour before this step).
- **Reads fail closed.** `readAccess` turns a stored role this build does not know into `viewer`, and `levelFor` does the
  same if handed a raw document; writes still refuse it.
- **`manifest` reports `comment`** next to `level`; `can('comment')` is served on the `user` capability.

