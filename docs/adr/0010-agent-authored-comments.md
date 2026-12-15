# ADR 0010 — Agent-authored comments, with declared origin

**Status:** proposed · **Date:** 2026-12-15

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
