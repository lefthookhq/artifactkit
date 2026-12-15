# ADR 0010 — Agent-authored comments, with declared origin

**Status:** accepted and implemented on `feat/agent-authored-comments` · **Date:** 2026-12-15

## Context

Comments are how people react to an artifact. Agents already read them (`artifact_comments`) and answer them
(`artifact_comment_reply`), and a host such as seanspeaks.me has gone further and lets an agent *start* a
thread and resolve one. The kit's MCP surface stops short of that: there is no way for an agent to open a
thread on a block, and no way to say who, in a sense that matters, is speaking.

Three things are missing, and they are separate problems.

1. **Starting a thread.** `openThread` exists in the application layer, but no tool exposes it, so an agent
   can only reply to a thread a human began. An agent that has reviewed a page, or finished a revision, cannot
   leave a note on the block it means.
2. **Closing one.** `setThreadStatus` is likewise unreachable from MCP. An agent that fixed what a reviewer
   asked for cannot mark the thread resolved, so the human has to.
3. **Saying where it came from.** An agent comment today is indistinguishable from a human one, or is
   labelled with a free-text author name. "Claude" says little: there are several models, several clients
   (a CLI session, a desktop app, a scheduled routine), and many sessions. A reader deciding how much weight
   to give a note wants to know *which agent, from where, doing what*. A host debugging a bad comment wants a
   session to go and look at.

A fourth thing must not be lost: an agent acts **for** a principal. The authenticated caller is the person (or
service) whose permission it is exercising. Provenance describes the agent; it never replaces the principal.

## Decision

**A comment may carry an optional, declared `origin`. Agent tools to open, reply to and resolve threads are
added to the MCP surface behind an explicit host opt-in.**

### 1. `origin` on a comment

```ts
interface CommentOrigin {
  readonly kind: 'agent';          // closed set today; room for 'automation', 'import'
  readonly agent: string;          // the model or product, e.g. "Claude Fable 5.2". 1-64 chars
  readonly client?: string;        // where it ran, e.g. "Claude Code", "scheduled routine". 1-64
  readonly session?: string;       // opaque session / run identifier. 1-128, [A-Za-z0-9._:-]
  readonly context?: string;       // why it is commenting: the task, in a sentence. 1-500, plain text
}
```

`CommentEntry` gains `origin: CommentOrigin | null`. A human comment has `null`, which is also what every
existing comment reads as, so the change is additive.

**The origin is declared, not verified.** The caller supplies it. The kit's job is to carry it faithfully,
bound it, and make it visible. It must never be used to grant anything: authorization comes from the
authenticated principal and the artifact's access settings, exactly as for a human comment, and an agent
comment can do nothing a human with the same credential could not. The viewer therefore labels the fields as
"reported by the agent".

`authorId` keeps its meaning: the authenticated principal the agent is acting for. `authorName` is what shows
as the byline. For an agent comment the tool defaults it to `"<agent> for <principal display name>"` unless
the host supplies one, so the byline is honest about both parties.

Bounds are enforced in the domain (not the adapter), with the same posture as `MAX_COMMENT_CHARS`: reject, do
not truncate silently. Every field is plain text. No viewer renders any of it as HTML or as a link.

### 2. Tools

Added to `createArtifactTools`, **off by default**, enabled by `agentComments: true` (the same shape as the
other opt-in tool groups):

| Tool | Does | Notes |
|---|---|---|
| `artifact_comment_add` | open a thread | `{ id, body, anchorKey?, quote?, version?, origin? }` |
| `artifact_comment_reply` | reply (exists) | gains optional `origin` |
| `artifact_comment_resolve` | resolve or reopen | `{ id, threadId, status }` |

`artifact_comment_add` resolves its anchor **before** writing. With `anchorKey`, the tool reads the stored
HTML of the target version and checks that an element with that `data-artifact-key` exists. If it does not, the
call fails with `anchor_not_found` and returns the keys that do exist (capped), because an agent that guessed
a key needs the list, and a pin that points at nothing is worse than no comment. With only `quote`, the thread
is anchored by text and will bind or orphan as any text-anchored thread does. With neither, it is a document
thread. `version` defaults to the latest.

Comment permission is checked per call, against the artifact, as for `artifact_comment_reply`. A thread of
another artifact is the same `not_found` as one that does not exist.

### 3. Events

`comment.thread.created` and `comment.created` gain `via: 'agent'` when an origin is present, so activity
feeds, webhooks and notification rules can treat an agent note differently from a human one without reading
the comment.

### 4. Storage

`origin` is one nullable JSON column (or the store's equivalent) on the comment. Adapters round-trip it
unchanged. A host that owns its own tables adds a single additive migration; a host that never enables the
tools never needs to. The HTTP comment-store adapter forwards `origin` in the comment body and reads it back,
so a host that fronts its own routes (ADR for `createHttpCommentStore`) is a one-field change.

### 5. Viewer chrome

The comment viewer (`@artifactkitdev/core/browser/comments`) shows an **agent badge** beside the byline of any
comment with an origin. The badge is a real button: hover, keyboard focus and tap all open a small card with
the reported fields (agent, client, session, context), titled "Reported by the agent", and it closes on
Escape or blur. The card is a labelled popover (`aria-describedby`), never hover-only, and the fields are set
as text content. Without an origin nothing renders, so existing hosts see no change.

## Consequences

- An agent can review a page, leave anchored notes where it means, read the replies, change the page, reply
  "fixed in v3" and resolve, which closes the loop the read-only tools left open.
- A reader can tell an agent note from a human one and see where it came from, without the kit claiming a
  verification it cannot perform.
- Hosts that do not want agents writing comments change nothing: the tools stay off.
- A bad actor with comment permission can already post text. Declared origin gives them one more place to
  post text, which is why it is bounded, plain, and clearly labelled as reported rather than checked.

## Alternatives considered

- **A distinct agent principal (`authorId: "agent:…"`).** Loses the link to whoever authorised it and invites
  hosts to treat "agent" as a permission class. Rejected: the principal stays the principal.
- **Free-text byline only.** What exists. Not machine-readable, not filterable, no session to debug from.
- **Signed attestations of origin.** Would make the fields verifiable. Real work and a key-management story;
  out of scope, and the decision does not preclude it (`origin` can grow a `proof` later).
- **Anchoring by quote only.** Tolerates a wrong key but produces orphans quietly. The key check, with a
  useful error, is cheaper for everyone.

## Implementation notes

- Domain: `CommentOrigin`, validation, `origin` on `CommentEntry`, threaded through `CommentThread.open` and
  `reply`.
- Application: `openThread` and `replyToThread` accept `origin`; add an anchor-existence check helper that
  reads the version body and extracts `data-artifact-key`s.
- MCP: `artifact_comment_add`, `artifact_comment_resolve`, `origin` on `artifact_comment_reply`, gated by
  `agentComments`.
- Adapters: memory, Postgres and HTTP comment stores round-trip `origin`; the Postgres adapter documents the
  additive column.
- Browser: agent badge and card in the comment viewer; tests cover keyboard, Escape and no-origin rendering.
- Release: a minor version (additive, opt-in), with a changeset.

### As implemented

The implementation follows the decision above. These are the places it differs from, or fills in, what the notes
above say.

- **`artifact_comment_resolve` already existed.** It shipped in 0.10 behind `resolveComments` with a boolean
  `resolved`. Rather than add a second tool or break callers, the existing tool now also accepts `status`
  (`"open"` or `"resolved"`, as in the table above), keeps `resolved`, and refuses the two when they disagree. It
  is listed when `resolveComments` **or** `agentComments` is on. Hosts that only enabled `resolveComments` gain
  nothing else.
- **"The same comment permission check as `artifact_comment_reply`" is the owner check.** The MCP comment tools
  are owner-scoped today (`requireOwner`), so `add` and `resolve` are too. A host with collaborators and a
  finer permission model authorizes in its own mount, as `docs/agent-allowances.md` already says for resolve.
- **`origin` on `artifact_comment_reply` appears only with `agentComments`.** Without the opt-in the schema
  omits it and a call that sends one is refused (`invalid`), so enabling nothing changes nothing.
- **Host-supplied byline.** The "unless the host supplies one" clause is the `agentAuthorName` option on
  `createArtifactTools`. A comment with no origin is attributed to the principal's own name, with no agent
  wording.
- **A new error code, `anchor_not_found`,** joins `DomainErrorCode` (and maps to 404 in the HTTP error mapper).
  The error detail carries `anchorKey`, `version`, `existingKeys` (25 at most) and `totalKeys`.
- **Anchor ids are the stock picker's, not the component bridge's.** `comments: true` injects `comment-picker.ts`,
  which lists every visible element as `<tag>:<fnv1a(label[0..80])>:<ordinal>` and never reads
  `data-artifact-key`; `mountCommentViewer` binds against that list. The separate `component-bridge.ts` (opt-in,
  `<tag>:key:<key>:<n>`) is a different scheme. Left Hook's staff viewer takes the picker path. The tool therefore
  resolves a key to the picker's id for that element (a wrapper with nothing visible resolves to its first visible
  descendant, or fails with `anchor_not_found`) and stores the picker's label as `anchorText`, which lets a
  bridge-scheme host rebind by text instead of orphaning. This is done by rebuilding the picker's scan from markup
  (`domain/anchor/keys.ts`), since there is no layout server-side: visibility is approximated, and
  `tests/anchor-parity.test.ts` runs the real picker in jsdom over the same pages and asserts the ids are equal, that
  keys and quotes resolve to ids the picker reports, and that the thread binds exactly, including after a republish
  with unchanged content.
- **Quote-only anchors are best effort.** The tool picks the innermost visible element whose label holds the quote
  (whitespace and case ignored) and stores its picker id. When none matches, the comment is still written, as the ADR
  allows ("will bind or orphan"), and the result says `anchoredBy: "quote_unmatched"` so the agent knows the pin
  will orphan. The key path never orphans on an unchanged version.
- **Anchor keys are read with the repo's tag scanner and an attribute tokeniser,** not a regex over the page, so
  a key named in a comment, a `<script>`, a `<textarea>` or another attribute's value is not a key.
- **Origin is validated strictly on write and leniently on read.** Writes reject unknown fields, control,
  line-separator, zero-width and bidi-override characters as well as the length and pattern bounds. The Postgres and Supabase
  stores and the viewer turn a malformed stored origin into `null`, so a thread never becomes unreadable because of
  one field. The JSON stores (memory, filesystem, KV) and the HTTP adapter return what was written, which the
  domain validated, and only fill in `null` where the field is missing.
- **The Supabase adapter was in scope too.** The ADR names memory, Postgres and HTTP; the filesystem, Workers KV
  and Supabase stores carry the field as well (JSON stores need no migration; Supabase gets the additive column
  and RPC change). The Supabase runtime schema version is deliberately not bumped. A host must re-run the
  idempotent schema before enabling `agentComments`.
- **The HTTP store forwards `origin` only when present.** The stock REST routes (`http/api.ts`) are the human
  comment path and do not accept it. An owning app that wants agent comments through its own routes adds the field.
- **No OpenAPI or registry artifact changes.** `docs/openapi.json` describes the REST routes, which are
  unchanged, and `server.json` describes the hosted endpoint, not a tool list.
- **Viewer details.** The card is `role="tooltip"` with `aria-labelledby` on its title, pointed to by the badge's
  `aria-describedby`, and ends with "Declared by the agent, not verified." An open card closes on a refresh rather
  than surviving a re-render. Parts `agent-badge` and `origin-card` are exposed.
