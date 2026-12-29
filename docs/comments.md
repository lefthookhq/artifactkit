# Element comments and customizable viewer chrome

Comments belong to the shared artifact, not to an agent vendor. The core already owns threads, replies, resolution and version-aware anchor binding. The optional `@artifactkitdev/core/browser/comments` entry adds the picker, a trusted host bridge, a default comment client and framework-independent viewer chrome. No React, database vendor or realtime service is required.

## Try it

From the source checkout, using the pinned Node/npm toolchain:

```sh
npm ci
npm run demo:comments
```

Open http://localhost:8791. If that port is occupied, use `PORT=8793 npm run demo:comments`. This is a loopback-only, in-memory demonstration with a development identity. Restarting resets it. It is not a production authentication system.

Read the artifact, open the speech-bubble button at the top right, then select **Select element**. Click/tap a heading, row, image, SVG, button or other visible DOM element. The composer quotes that element. Post, reply, resolve, filter resolved threads and jump back to an element. Escape cancels selection or closes the drawer. The sidebar overlays the page rather than changing its layout; on small screens it becomes a full-width sheet.

## Enable automatic instrumentation in a host

The agent publishes ordinary HTML. Enable the bridge once in the host's serving adapter:

```ts
const app = createApp({
  deps,
  auth,
  baseUrl: 'https://api.example.com',
  artifactsHost: 'artifacts.example.com',
  frameAncestors: ['https://app.example.com'],
  comments: true,
});
```

`createArtifactHandler` accepts the same `comments` option. It appends the official picker only to signed `/v/:id` views at response time. Stored source, version bodies and raw top-level share responses remain unchanged. Public `/s/:token` shares still deny framing. A comment-capable shared viewer needs its own host authorization and view-grant policy; the option does not create public commenting permissions.

Custom servers can use `withCommentPicker(html)` themselves. It composes a trailing inline script without regex-rewriting authored HTML; browsers place the script in the document body. The runtime and composition helper are idempotent. The artifact's existing sandbox and `connect-src 'none'` stay in force.

## Mount the default chrome

Bundle this code into your trusted viewer, outside the iframe:

```ts
import {
  mountCommentViewer,
  createCommentClient,
} from '@artifactkitdev/core/browser/comments';

const viewer = mountCommentViewer({
  frame: document.querySelector<HTMLIFrameElement>('#artifact')!,
  version: displayedVersion,
  client: createCommentClient({ artifactId }),
  canComment: permissions.comment,
  canResolve: thread => permissions.resolve(thread),
  experience: 'document',
});
```

Supply the actual displayed version, not whichever version happens to be latest. The host still owns the iframe URL, its `sandbox="allow-scripts"` policy, its permitted framing origin and all identity/permission decisions. The client uses existing same-origin authentication. If APIs are elsewhere, supply a custom `CommentClient` with your authorized transport; never put API credentials into the artifact HTML or picker messages.

The stock HTTP comment routes are owner-scoped. Hosts with delegated/team/share permissions implement those policies in their own driving adapters and provide a matching client. Setting `canComment: true` in a browser only changes controls; it never grants server access. HTTP requests for another owner's thread/artifact are refused. A thread cannot be attached through HTTP to a nonexistent version.

The stock client follows the artifact activity cursor while the comment viewer is mounted. Comment events prompt it to fetch the current thread list. Destroying the viewer stops polling. On a host without a cursor, readers can use Refresh. Pass `live: false` to manage refresh yourself, or supply a custom client's `subscribe` method to use a push transport.

## Customize or replace the chrome

The returned controller exposes `open`, `close`, `show`, `hide`, `toggle`, `isShown`, `isOpen`, `startSelection`, `refresh`, `setPermissions`, `hasDraft`, `destroy`, and its host `element`.

- Override inherited `--ak-comment-ink`, `--ak-comment-paper`, `--ak-comment-muted`, `--ak-comment-line`, `--ak-comment-accent` and `--ak-comment-width` properties on `viewer.element` or an ancestor.
- Style the open shadow-root parts: `trigger`, `panel`, `stream`, `thread`, `composer`, `input`, `submit`. Example: `[data-artifactkit-comments]::part(trigger) { top: 12px; right: 12px; }`.
- Supply `title`, `selection` or a `container` to fit the host. Use `styleNonce` for a host style nonce, or `styles: false` and provide your own stylesheet in the open shadow root.
- Use `createCommentHost` and `CommentClient` directly to build a React, Vue or other frontend. They are the headless integration boundary; no framework ships in this entry.

Drafts survive panel close and failed requests. Before replacing the artifact or displayed version, consult `hasDraft()`, obtain the reader's decision about discarding it, then destroy and remount with the new context. Do not reuse a mounted controller after silently changing the iframe's artifact/version.

## Margin widgets and show/hide

By default the viewer is one floating panel. Pass `widgets` to also show comments in the margin, next to the block each thread is about, with a single switch for all of them.

```ts
const viewer = mountCommentViewer({
  frame, version: displayedVersion, client, canComment: permissions.comment,
  widgets: true, // or { side: 'left', shown: false }
  onChange: ({ shown, openCount }) => { headerButton.setAttribute('aria-pressed', String(shown)); headerBadge.textContent = String(openCount); },
});
headerButton.addEventListener('click', () => viewer.toggle());
```

What is drawn, all inside the viewer's shadow root and never inside the artifact frame:

- A compact marker beside each block that has threads, on the margin side, with the thread count. Markers that would overlap stack downward. A marker is a `<button>` with `aria-expanded`, `aria-controls` and a label that includes the block's text.
- A card that opens on click, hover or keyboard focus, in the margin on the side away from its block (to the right of a right-hand marker, to the left of a left-hand one), so it does not cover the text it is about. It flips to the other side, or moves below or above the block (joined to the marker by an invisible strip so hovering still reaches it), only when the margin has no room, and it always stays inside the viewer. It is as tall as its content up to the viewer height; when taller, the threads scroll inside it while the header and the "Open in discussion" button stay in view. It shows the whole thread, a reply box, Resolve, the agent badge from ADR 0010, and an "Open in discussion" button for the panel. One card is open at a time. A click pins it; Escape, a press elsewhere or the close button closes it, and Escape returns focus to the marker. The block is outlined in the frame while its card is open.
- A "Page comments" card for threads on the whole page and a "Not on this version" card for threads whose block is gone, at the top of the margin.
- Under 700px wide there are no markers. The panel is the only surface and becomes a modal bottom sheet. Card animation is off under `prefers-reduced-motion: reduce`.

Anchored threads are placed once the picker has reported anchors; before that they are only in the panel. Resolved threads follow the panel's filter, so by default only open threads get markers.

| Option | Meaning |
| --- | --- |
| `widgets` | `false` (default) draws nothing new. `true` or `{ side?: 'right' \| 'left', shown?: boolean }`. `shown` is the initial state, default `true`. |
| `onChange({ shown, openCount })` | Called when either value changes: the first value after mount, `show`/`hide`/`toggle`, and thread refreshes. `openCount` is the number of open threads. |

| Method | Meaning |
| --- | --- |
| `show()`, `hide()`, `toggle()` | Show or hide every widget. `hide()` also stops the frame measuring and clears the highlight. With `widgets` off they open and close the Discussion panel instead, so one header button works in both modes. |
| `isShown()` | Whether the comments layer is visible: the widgets, or the panel when `widgets` is off. |
| `isOpen()` | Whether the Discussion panel is open. |

Open-shadow-root parts for styling, in addition to the ones above: `widget-layer`, `marker`, `widget` (the card) and `widget-body` (the scrolling area between the card's header and footer). They use the same `--ak-comment-*` properties. Example: `[data-artifactkit-comments]::part(marker) { border-radius: 50%; }`.

### The in-frame protocol behind it

Hosts that build their own frontend on `createCommentHost` get the same geometry:

- `host.track(ids)` asks the picker to measure those anchor ids (at most 1500; `[]` stops). It is re-sent automatically after the frame reconnects.
- `onRects(map)` receives `Map<anchorId, { x, y, width, height }>` in the frame's viewport coordinates, re-measured on scroll, resize and DOM change (one measurement per animation frame, sent only when something moved) and limited to ids you tracked.
- `host.highlight(id | null)` outlines one block in the frame without scrolling.

The picker sends nothing new until `track` is called. Messages are validated on both sides: ids must be picker ids, at most 1500 entries, finite numbers under 100000 in magnitude, and the same origin, source and session checks apply as for every other picker message. See [ADR 0014](adr/0014-margin-widgets-for-anchored-comments.md).

## Experience presets, not separate products

| Preset | Discussion title | Element selection | Intended template emphasis |
| --- | --- | --- | --- |
| document | Discussion | On | Review and collaborative writing |
| mockup | Feedback | On | Feedback on individual interface elements |
| presentation | Questions | Off by default | Reading/presenting with unobtrusive audience questions |
| sales-room | Questions | On | A shared buying conversation alongside content |

See [experience template concepts](experience-templates.md) for the proposed starter content and extension boundaries. These are chrome defaults you can override. They do not implement slide playback, CRM integration, a lead form, billing, account identity, analytics or a complete sales-room template. Those features compose through host adapters and existing artifact capabilities.

## Anchors and boundaries

Anchor IDs use element kind plus a hash of normalized visible text and an ordinal. The existing pure binding policy finds exact anchors, rebinds edited text of the same kind by similarity, or leaves an orphan visible with its original quote. Pixel geometry is not persisted. Canvas/SVG elements can be selected as DOM elements; individual drawn chart points need a renderer-specific adapter. Closed shadow-root interiors and nested third-party frames are not traversed.

The picker reports bounded inventories (at most 1,500 anchors), quotes (160 characters), selections and cancellation. It ignores hidden nodes, scripts and form-field values. It does not record the values typed into inputs, textareas or editable regions. The first-party runtime communicates only with its parent window. The host validates the mounted WindowProxy, protocol version, message shape and current per-document session. These checks reject unrelated frames and stale messages; they do not turn hostile HTML into a trusted author. Render comment/anchor text as text and enforce all author/artifact permissions server-side.

Selection is explicit. Outside selection mode, page controls and keyboard behavior are left alone. When the picker cannot connect, the element-selection action is unavailable and document comments still work. Teardown removes host listeners/polling and disables selection in the mounted frame.

## Agent-authored comments

[ADR 0010](adr/0010-agent-authored-comments.md). An agent can open a thread on the block it means, reply, and
resolve, and a reader can tell which agent spoke and from where. Everything here is opt-in: a host that changes
nothing gains nothing.

### Enable the tools

```ts
const tools = createArtifactTools(deps, {
  auth,
  agentComments: true,
  // optional: replace the default byline "<agent> for <principal display name>"
  agentAuthorName: ({ origin, principal }) => `${principal.label} (via ${origin.client ?? origin.agent})`,
});
```

| Tool | Arguments | Result |
|---|---|---|
| `artifact_comment_add` | `id`, `body` (1-4000), optional `anchorKey`, `quote` (1-160), `version`, `origin` | `{ id, threadId, status, version, anchoredBy, anchor, comment }` |
| `artifact_comment_reply` | `id`, `threadId`, `body`, optional `origin` (the tool already exists; `origin` appears only with `agentComments`) | `{ id, threadId, status, comment }` |
| `artifact_comment_resolve` | `id`, `threadId`, and `status` (`"open"` or `"resolved"`) or the older boolean `resolved` | `{ id, threadId, status }` |

Hosts that want exactly the comment tools can mount `only: TOOL_GROUPS.comment`; unlisted tools are also refused in `call()`.

`artifact_comment_resolve` has existed since 0.10 behind `resolveComments`. It is now listed when either
`resolveComments` or `agentComments` is on, and it accepts `status` as well as `resolved` (if both are sent they
must agree).

Who is speaking is never an argument. `artifactId` and `authorId` come from the authenticated principal, and the
permission check is the one `artifact_comment_reply` already makes (owner of the artifact). A thread that belongs
to another artifact is `not_found`, the same as one that does not exist. `authorName` defaults to
`"<agent> for <principal display name>"` when an origin is declared, and to the principal's own name when none
is; a host can replace the former with `agentAuthorName`.

### Where the comment goes

`artifact_comment_add` resolves its anchor from the stored HTML of the target version **before** it writes:

- `anchorKey` must match a `data-artifact-key` that exists in that version. If it does not, the call fails with
  `anchor_not_found` and returns `existingKeys` (at most 25) and `totalKeys`, so an agent that guessed can correct
  itself instead of pinning a comment to nothing.
- `quote` alone anchors by text. When a visible element of that version holds the text (the innermost one, as a
  person would click it), the thread binds to it (`anchoredBy: "quote"`). When none does, the comment is still written and
  reported as `anchoredBy: "quote_unmatched"`; it will show as orphaned, like any text anchor whose block is gone.
- Ids are the ones the **stock picker** reports (`comments: true` with `mountCommentViewer`): `<tag>:<hash of the
  element's label>:<ordinal>`. The picker never reads `data-artifact-key`; the key only names the block, and the
  thread is stored under the picker's id for it, with the picker's label as `anchorText`. The server derives that
  from the stored HTML without layout, so it approximates what is visible (hidden and `aria-hidden` subtrees,
  inline `display:none`, wrappers with no content); a page whose CSS hides or sizes elements in ways the markup does
  not show can shift an ordinal. Hosts that install the separate artifact-side bridge (`installCommentBridge`, ids
  `<tag>:key:<key>:<n>`) will not match exactly; those threads rebind by text instead, since the label is stored.
- with neither, it is a document thread (`anchoredBy: "document"`).
- `version` defaults to the latest. A version that does not exist is `not_found`.

### The `origin`

```ts
interface CommentOrigin {
  kind: 'agent';
  agent: string;      // the model or product, 1-64 characters
  client?: string;    // where it ran ("Claude Code", "scheduled routine"), 1-64
  session?: string;   // opaque session or run id, 1-128 of [A-Za-z0-9._:-]
  context?: string;   // why it is commenting, one sentence, 1-500
}
```

Every field is plain text. The domain rejects anything outside the bounds, any unknown field, and any control,
line-separator, zero-width or bidirectional-override character; it never truncates or repairs. `CommentEntry.origin`
is `CommentOrigin | null`, and every comment stored before this existed reads as `null`.

**The origin is declared, not verified.** The caller supplies it. The kit carries it faithfully, bounds it and shows
it as "reported by the agent". It never grants anything: authorization is the authenticated principal's and the
artifact's access settings, exactly as for a human comment, so an agent comment can do nothing a human with the same
credential could not. Do not build a permission, a rate limit exemption or an audit conclusion on it. Signed
attestation would be a separate decision (it could arrive as a `proof` field).

### Events

`comment.thread.created` and `comment.created` carry `via: "agent"` when the comment has an origin, and no `via`
otherwise, so activity feeds, webhooks and notification rules can treat an agent note differently without reading
the comment. `artifact_events` returns it.

### Storage

`origin` is one nullable JSON value on the comment. The memory, filesystem, Workers KV, Postgres, Supabase and
HTTP comment stores round-trip it unchanged. Hosts that never enable the tools need no migration.

- **Postgres adapter.** `adapter.schema` now includes the additive statement below and is idempotent; apply it
  as usual. A host that owns its tables runs it once **before** upgrading, because the adapter selects the column:
  ```sql
  alter table comment add column if not exists origin jsonb;
  ```
- **Supabase adapter.** `SUPABASE_SCHEMA_SQL` adds `artifactkit.comment.origin` and updates
  `artifactkit_get_thread` and `artifactkit_put_thread`. Re-run the schema before enabling `agentComments`: an
  older function ignores the field, which would drop an origin silently. The runtime schema version is not bumped,
  because the change is optional.
- **HTTP comment store.** `createHttpCommentStore` sends `origin` in the create and reply bodies, only when the
  comment has one, and reads it back from the list route. The stock REST routes in `http/api.ts` do not accept it:
  they are the human comment path. A host that fronts its own routes and wants agent comments through them adds
  one field to its create and reply handlers and passes it to `openThread` / `replyToThread`, after validating it
  with `validateOrigin` (exported from `@artifactkitdev/core/domain`).

Application callers use the same fields: `openThread` and `replyToThread` take `origin`, and
`resolveCommentTarget(deps, { artifactId, version?, anchorKey?, quote? })` is the anchor check the tool uses.

### The badge in the viewer

`mountCommentViewer` shows an **Agent** badge beside the byline of any comment with an origin. It is a real
`<button>`. Hover, keyboard focus and tap open a small card titled "Reported by the agent" listing agent, client,
session and context, with a line saying the details are declared, not verified. Escape (which closes the card before
the panel), blur, a press elsewhere, and a refresh close it. The badge points at the card with `aria-describedby`.
All fields are set as text content, never as markup, and an origin the server returns malformed is ignored.
Comments without an origin render exactly as before.

The card uses the same `--ak-comment-*` properties as the rest of the chrome. Two more open-shadow-root parts are
exposed for styling: `agent-badge` and `origin-card`.

## Suggested edits

A suggestion is a comment that carries a patch: somebody who may not publish proposes a small edit, and somebody who may
publish accepts or rejects it (ADR 0016 section 4, ADR 0017 section 3). Off unless you turn it on.

### Turn it on

```ts
const deps = {
  /* … */
  suggestions: {
    // Optional. Ties your signed-in caller to an address you have verified, so an email grant counts.
    identify: async ({ principal }) => {
      const person = await people.find(principal.id);
      return person ? { kind: person.staff ? 'staff' : 'guest', verifiedEmail: person.verifiedEmail } : null;
    },
    // Optional. Anything left out keeps DEFAULT_SUGGESTION_LIMITS.
    limits: { maxPendingPerArtifact: 40 },
  },
};
```

Without `identify`, every caller is staff with no address, so only the owner and your `ArtifactPolicy` decide. Never take
`verifiedEmail` from the request. Return `null` for a caller you do not know. Anything other than exactly
`kind: 'staff'` is treated as a guest.

The comment store must be able to keep a suggestion. Memory, filesystem and Workers KV do. Postgres and Supabase need
[one column and an option](native-stores.md#the-suggestion-column-adr-0016). The [HTTP comment store](http-comment-store.md)
cannot, and refuses with `unsupported` instead of losing the patch.

### Before you turn it on: existing editors

**With suggestions on, an email grant of `editor` that has no `editMode` means `suggest`.** Those people stop publishing
directly and propose instead. Give anyone who should keep publishing `editMode: 'direct'` first:

```ts
withEmailGrant({ settings, email, role: 'editor', editMode: 'direct' });
```

With suggestions off, a grant without `editMode` publishes as it always has. A grant that says `'suggest'` never
publishes, on or off. The same default goes to a grant store you build yourself:
`grantStoreOverAccess(access, inner, clock, { defaultEditMode: 'suggest' })`.

### Who may do what

Worked out from live settings on every call.

| | Propose | Accept or reject |
|---|---|---|
| Owner | yes | yes, except accepting their own |
| Staff | the policy allows `suggest` or `write`, or they hold an `editor` grant | the policy allows `write`, or their `editor` grant is `direct`; never accepting their own |
| Guest | they hold an `editor` grant in force | never |
| Viewer, commenter, contributor, somebody who only has the link | no | no |

A grant counts only while the artifact has a live link. `ArtifactPolicy.authorize` is asked about a new action,
`'suggest'`, and about `'write'` for deciding; a policy that answers only for actions it knows refuses both.
`visibilityPolicy` treats `suggest` like `comment`.

### Rules for an edit

Each edit is `{ oldStr, newStr }` and `oldStr` must match the page source exactly once. It is checked when proposed and
again when accepted, with the same page policy as any update.

| Limit | Default |
|---|---|
| Edits in one suggestion | 10 |
| Characters in one `oldStr` | 4,000 |
| Bytes added in all | 8 KiB |
| Pending in one thread / on one artifact | 3 / 20 |
| The same edits again from the same person | refused for 5 minutes |
| Expires after | 14 days |

A suggestion is `pending`, then `accepted`, `rejected`, `withdrawn`, `expired`, or `stale` when its text no longer matches
the page. Expiry and staleness are worked out when somebody looks, so there is no job to run.

Accepting needs the version the reviewer looked at. If the page moved since, nothing is applied and the answer is
`conflict`. If it is the same, the suggestion becomes a new version by its author, `artifact.updated` records who accepted
it, and the thread resolves with a note.

### REST

These routes, and their part of `/openapi.json`, exist only when suggestions are on.

| Route | Body | Answer |
|---|---|---|
| `POST /api/artifacts/{id}/suggestions` | `{ body, baseVersion, edits, threadId? }`, or `replace: { anchorId, text }` in place of `edits` | 201 with the suggestion |
| `GET /api/artifacts/{id}/suggestions/block?version=&anchorId=` | | `{ text, editable, reason, … }`: a block's own words |
| `GET /api/artifacts/{id}/suggestions/{sid}` | | its status; the author and reviewers only |
| `GET /api/artifacts/{id}/suggestions/{sid}?against=current` | | what accepting would change now, and `currentVersion` |
| `POST …/{sid}/accept` | `{ expectedVersion }` (required) | the suggestion and the new `version` |
| `POST …/{sid}/reject` | `{ reason? }` | the suggestion |
| `POST …/{sid}/withdraw` | | the suggestion; its author only |

`replace` rewrites the words of one block and keeps its markup. A change that runs across formatting, such as half of a
bold phrase, is refused with a message, and the person can make a smaller change or leave a comment.

### MCP

`artifact_update` sent with `edits` by somebody who may suggest and does not own the artifact creates a suggestion. The
answer has `published: false`, a `suggestionId` and a `threadId`. A whole document in `html` is refused with a message
asking for `edits`. `artifact_suggestion_status` reports what happened. **There is no tool that accepts.** Suggested text,
comments that carry it, and a reviewer's reason come back marked `trust: 'untrusted'`.

### In the viewer

```ts
mountCommentViewer({
  frame, version, canComment: true,
  client: createCommentClient({ artifactId }),   // has the suggestion calls
  suggestions: {
    propose: true,                                // "Suggest edit" on a selected block
    decide: mayPublish,                           // Accept and Reject
    isOwn: (comment) => comment.authorId === me,  // Withdraw in place of Accept
    onAccepted: () => location.reload(),          // the page has a new version
  },
});
```

These switches only choose which buttons to show; the server decides. A thread with a suggestion always shows its
before and after, even with no options set. Everything in the card is set as text, and characters that hide or reorder
text are spelled out (`[U+202E]`), because somebody is about to approve what they read. Accept stays disabled until the
change has been checked against the current page, and says which version it will create.

A client of your own supports this by adding an optional `suggestions` object (`SuggestionClient`). Parts for styling:
`suggestion`, `suggestion-diff` and `suggest-composer`. `npm run demo:comments` has one waiting.

### Rolling back

Turn `Deps.suggestions` off. The routes, tools and buttons go away, editors without an `editMode` publish again, and
stored suggestions stay on their comments.

## Optional viewer controls and version history

Leave `viewerActions` unset on `mountCommentViewer` to keep the one-click comment button. Supply a map of authorized actions to group them with Comments in a floating pill that opens as a bottom bar on phones. The host owns all requests and permissions.

For a viewer without comments, mount the same controls directly.

```ts
import { mountViewerControls, mountVersionShelf } from '@artifactkitdev/core/browser/viewer';

const shelf = mountVersionShelf({
  frame, // current document element or iframe
  currentVersion: 3,
  trigger: false,
  versions: [
    { id: 'draft', version: 2, createdAt: '2026-10-19T16:00:00Z', summary: 'Revised agenda' },
    { id: 'draft', version: 1, createdAt: '2026-10-18T09:00:00Z' },
  ],
  onSelect: entry => inspectVersion(entry.version),
});
const controls = mountViewerControls({ actions: {
  history: { onClick: () => shelf.open() },
  close: { onClick: () => closeReader() },
} });
// On teardown call controls.destroy() and shelf.destroy().
```

Selection is for inspection. Require a separate confirmation and check the current version before restoring. Only set `author.confirmed` using a verified host identity. A self-declared agent name is insufficient. The shelf uses schematic miniatures from optional `miniature.accent` and `miniature.blocks` values. It never executes historical HTML or fetches thumbnails.

For strict style policies, both standalone controls accept a trusted `styleHref` or `styleNonce`. The module exports `VIEWER_CONTROLS_CSS` and `VERSION_SHELF_CSS`. Escape dismisses the active surface. Both components respect reduced motion.
