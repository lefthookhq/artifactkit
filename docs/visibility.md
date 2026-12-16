# Visibility and read policy

By default every MCP tool is owner-only: you can read, list, search and comment on what you published, and nothing
else. A host whose artifacts belong to a team wants more: teammates read and comment on each other's artifacts,
while publishing, updating, sharing and deleting stay with the owner. Three small, optional pieces do that
(ADR 0011, section 2). A mount that configures none of them answers byte for byte what it always did.

| Piece | What it is |
|---|---|
| `Deps.policy` | An `ArtifactPolicy`: who beyond the owner may `read` and `comment`, and what `artifact_list` / `artifact_search` enumerate. |
| `ArtifactMeta.visibility` | `private` (the owner alone) or `team`, stamped at publish and changed by the owner. Absent reads as `private`. |
| `artifact_visibility` | The owner's tool to change it. Opt in by naming it in `only`. |

## Turning it on

```ts
import { createArtifactTools, visibilityPolicy } from '@artifactkitdev/core/mcp';
import { createPostgresAdapter } from '@artifactkitdev/core/adapters/postgres';

// 1. A store that keeps visibility (and, for multi-organisation hosts, the owner organisation).
const adapter = createPostgresAdapter(pool, { keepsVisibility: true, keepsOwnerOrg: true });

// 2. The policy: who counts as the team is the host's call.
const policy = visibilityPolicy({
  isTeamMember: (principal, meta) => directory.isMember(principal.id),
});

// 3. The tools. `artifact_visibility` is listed only because `only` names it.
const tools = createArtifactTools({ ...deps, policy }, {
  auth,
  only: [...TOOL_GROUPS.read, ...TOOL_GROUPS.write, ...TOOL_GROUPS.comment, ...TOOL_GROUPS.share, ...TOOL_GROUPS.visibility],
  defaultVisibility: 'private', // or 'team', or a function; see below
});
```

`isTeamMember(principal, meta)` receives the artifact so it can apply its own boundary. The caller's organisation
comes from `Principal.org`; `ArtifactMeta.ownerOrg` is the organisation recorded at publish (`keepsOwnerOrg`).

## What the policy decides

The kit asks the policy about an artifact **someone else owns**, for two actions:

| action | tools |
|---|---|
| `read` | `artifact_get`, `artifact_review`, `artifact_comments`, `artifact_events`, `artifact_state_get`, `artifact_state_list`, single-artifact `artifact_search` |
| `comment` | `artifact_comment_reply`, `artifact_comment_add`, `artifact_comment_resolve` |

- **The owner is never asked.** An owner can always read and comment on their own artifact, so a policy cannot lock one out.
- **Write and manage stay owner-only.** Update, restore, upload (update), state writes, share, unshare, delete and
  visibility are enforced by the artifact itself; the kit does not ask the policy about them. `ArtifactAction` names
  `write` and `manage` so `responses.success` can report them (`allowed`), and so a later release can delegate them.
- **A refusal keeps today's words.** `artifact_get` and the state tools answer `forbidden`; the review and comment
  family answer `not_found`; a single-artifact search answers `forbidden`. A policy that answers anything other than
  exactly `true` refuses, and a policy that throws fails the call (`internal`): it never opens the door.
- **Authorship stays honest.** A comment written by a teammate is authored by that teammate's `principal.id`; the
  byline is their label, or `Team member` when they have none, and an agent's byline is `<agent> for <label>`.

### `visibilityPolicy({ isTeamMember })`

`private`: the owner only. `team`: `read` and `comment` for whoever `isTeamMember` admits, and, when the artifact
records an `ownerOrg`, only for a principal whose `org` equals it. An artifact with no recorded organisation admits any
caller the host's `isTeamMember` admits. Its `scope` is the caller's own artifacts plus every `team` artifact of the
caller's organisation: never "everything". `ownerOnlyPolicy` is the default written out; configuring it is the same
as configuring nothing.

## Listing and search

If the policy has a `scope`, `artifact_list` enumerates `{ kind: 'visible' }`: the caller's own artifacts plus the
team's, newest change first, through `ArtifactStore.listVisible`. The tool then:

- accepts `mine: true` to list only the caller's own (the schema advertises `mine` only on such a mount);
- answers `total`, the number that matched before `limit`;
- marks each artifact with `mine` and, when the store keeps it, `visibility`;
- re-asks the policy about every artifact before returning it, across the first 500 matches and before the page is cut and `total` counted, so a store that lists too much cannot widen the answer, a refusal cannot leak through the count, and a refused artifact cannot crowd a readable one out of the page. Past 500 matches the rest is counted as the store counted it.

`artifact_search` without `artifactId` searches the same set. It walks the stores' bodies and **does not consult
`Deps.search`**, because a host's index is keyed by owner. A store that has no `listVisible` makes a visible scope
`unsupported`; it never falls back to the owner's list silently.

## Share links are redacted

A share link is a bearer capability, so only the owner is ever shown it. `shareUrl` is `null` in every view a
non-owner receives (get, list), whether or not the artifact is shared. Nothing else in these tools carries the token.

## `defaultVisibility`

`defaultVisibility` on the tool options is `'private'` (the kit's default), `'team'`, or a function
`({ principal }) => 'private' | 'team'`. It is read **once, when the artifact is published through these tools**
(including an upload ticket minted by `artifact_upload_url`) and stamped on the artifact. Changing it later never
alters an artifact that already exists; the owner changes one with `artifact_visibility`. A fixed `'team'` on a store
that does not keep visibility throws at construction; a function that answers `'team'` there is refused as
`unsupported` at that publish. REST publishes do not use it: they publish `private`. A host with existing artifacts
sets `team` on them explicitly, in its own data migration, not by changing a default.

## `artifact_visibility`

`{ id, visibility: 'private' | 'team' }`. Owner only, idempotent, and a metadata-only commit (the version does not
move and no link changes). It emits an `artifact.visibility_changed` event (webhook kind of the same name) and is
gated by the write gate as op `visibility`. It is never listed unless `only` names it, so no mount gains a tool by
upgrading; `hideUnwired` also hides it where the store does not keep visibility.

## Stores

| Store | What `keepsVisibility: true` needs |
|---|---|
| memory, filesystem, Cloudflare KV | nothing: the whole metadata record is kept; `listVisible` scans |
| Postgres | the idempotent schema (adds `artifact_meta.visibility`); `listVisible` is one query |
| Supabase | the idempotent schema (adds the column and `artifactkit_list_visible`); re-run it before the flag |

Without the flag a store's capabilities, SQL and RPC payloads are unchanged, and it refuses `team`. See
[native stores](native-stores.md).

## Not in this change

Delegating `write` and `manage`, guest and agent credentials (ADR 0013) and per-artifact grants. The policy port is
where those land.
