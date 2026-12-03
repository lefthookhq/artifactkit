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
  client: createCommentClient({ artifactId, live: true }),
  canComment: permissions.comment,
  canResolve: thread => permissions.resolve(thread),
  experience: 'document',
});
```

Supply the actual displayed version, not whichever version happens to be latest. The host still owns the iframe URL, its `sandbox="allow-scripts"` policy, its permitted framing origin and all identity/permission decisions. The client uses existing same-origin authentication. If APIs are elsewhere, supply a custom `CommentClient` with your authorized transport; never put API credentials into the artifact HTML or picker messages.

The stock HTTP comment routes are owner-scoped. Hosts with delegated/team/share permissions implement those policies in their own driving adapters and provide a matching client. Setting `canComment: true` in a browser only changes controls; it never grants server access. HTTP requests for another owner's thread/artifact are refused. A thread cannot be attached through HTTP to a nonexistent version.

`live: true` follows the existing artifact activity cursor with bounded long polling. Committed comment events invalidate the stream. Destroying the viewer aborts polling. If an event endpoint is absent or fails, the manual Refresh control continues to work. This is not a durable WebSocket/presence service; applications may provide their own `subscribe` callback and reconnect policy.

## Customize or replace the chrome

The returned controller exposes `open`, `close`, `startSelection`, `refresh`, `setPermissions`, `hasDraft`, `destroy`, and its host `element`.

- Override inherited `--ak-comment-ink`, `--ak-comment-paper`, `--ak-comment-muted`, `--ak-comment-line`, `--ak-comment-accent` and `--ak-comment-width` properties on `viewer.element` or an ancestor.
- Style the open shadow-root parts: `trigger`, `panel`, `stream`, `thread`, `composer`, `input`, `submit`. Example: `[data-artifactkit-comments]::part(trigger) { top: 12px; right: 12px; }`.
- Supply `title`, `selection` or a `container` to fit the host. Use `styleNonce` for a host style nonce, or `styles: false` and provide your own stylesheet in the open shadow root.
- Use `createCommentHost` and `CommentClient` directly to build a React, Vue or other frontend. They are the headless integration boundary; no framework ships in this entry.

Drafts survive panel close and failed requests. Before replacing the artifact or displayed version, consult `hasDraft()`, obtain the reader's decision about discarding it, then destroy and remount with the new context. Do not reuse a mounted controller after silently changing the iframe's artifact/version.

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
