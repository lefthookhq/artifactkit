---
"@artifactkitdev/core": minor
---

Land the collaboration work on top of element comments: `browser/comments` now also exports the artifact-side
component bridge (`installCommentBridge`, `isCommentMessage`, `commentAnchorId`, `bindAnchor`; its geometry anchor is
`ComponentAnchor` / `isComponentAnchor` so the picker's `CommentAnchor` is unchanged). The analytics cookie and the
injected comment picker compose on the audience route. Adds the `browser/protocol`, `application/state` and
`domain/access` entry points, and `application/access` and `adapters/posthog` entry points for hosts that consume them.
