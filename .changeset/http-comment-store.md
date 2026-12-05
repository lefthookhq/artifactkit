---
"@artifactkitdev/core": minor
---

Add `@artifactkitdev/core/adapters/http`: `createHttpCommentStore`, a `CommentStore` that keeps
comment threads in a deployment which owns Postgres, over the documented comment routes
(`GET/POST /api/artifacts/:id/comments`, `POST /api/comments/:threadId/replies`,
`PATCH /api/comments/:threadId`). `putThread` is expressed as create/reply/PATCH rather than an
upsert, so it is not atomic; see `docs/http-comment-store.md`.
