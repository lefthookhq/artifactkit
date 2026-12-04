# Optional component targeting

> Naming: `browser/comments` also exports the host-injected picker protocol (`comments: true`), whose
> `CommentAnchor` / `isCommentAnchor` are lean (id, kind, text). This artifact-side bridge's geometry-bearing
> anchor is exported as `ComponentAnchor` / `isComponentAnchor`; `isCommentMessage`, `CommentMessage`,
> `CommentPoint`, `commentAnchorId`, `installCommentBridge` and `bindAnchor` keep their names. The two
> protocols share the `artifactkit.comments` channel but use distinct message shapes (`select`/`anchors`/`cancel`
> versus the picker's versioned `ready`/`anchors`/`selected`/`cancelled`).

The `@artifactkitdev/core/browser/comments` module is optional. It discovers commentable HTML blocks,
reports ephemeral geometry and selection intent, and accepts parent-only mode/focus/rescan commands.
It does not store comments, make network requests, or know about users or deployment branding.

Prefer `data-artifact-key="stable-component-name"` on components whose text changes. Add
`data-commentable` to opt another element into discovery. Ordinary headings, paragraphs, list items,
tables, sections and figures are discovered automatically. Explicit keys retain identity through
text changes; repeated keys/text are disambiguated by ordinal.

Hosts validate source-window identity and `isCommentMessage`, provide a keyboard-accessible
component picker, enforce permissions on the server, and pass anchor ID/quote/displayed version to
`openThread`. Use browser-safe `bindAnchor` to show exact/rebound/orphan status. Never hide orphaned
threads or persist geometry. Treat every artifact message as untrusted input, not as a write command.

Selection mode captures clicks inside the artifact and Escape returns to browsing. Dispose the
bridge when unmounting. The trusted host owns all navigation, share policy and agent-chat integration.

Controls are targets too: buttons (including icon buttons), links, inputs, textareas, selects, summaries, labeled images, and common ARIA controls. Control labels use accessible names and associated labels; entered field values and selected option values are not sent as control quotes. Native control IDs provide stable keys when no explicit artifact key is supplied. Comment mode intercepts activation and pointer defaults; normal mode leaves controls interactive. `data-commentable="false"` excludes a subtree.

Selection messages may include a validated `point: { x, y }` in the iframe viewport, allowing a host to anchor its own composer near the click. Older senders without a point remain valid. The bridge owns targeting, geometry, source validation, and target outlines (customizable through `--artifactkit-comment-accent`). Standalone layouts, focus controls, popover placement, comment editors, and visual identity belong to the host; this module supplies no application chrome.

While selection mode is enabled, an iframe-local transparent shield intercepts hit testing, so underlying CSS hover styles, native title tooltips and pointer/mouse handlers do not activate. The bridge hit-tests beneath that shield and draws a light blue filled rectangle without changing artifact styles or layout. Customize its border with `--artifactkit-comment-accent` and fill with `--artifactkit-comment-fill`. Clicks, focus/drag defaults and artifact keyboard handlers are blocked during selection; native scrolling and Tab back to the host remain available. Escape, mode disable and disposal remove the shield and restore normal interaction. This is a selection affordance, not a security boundary against artifact scripts.
