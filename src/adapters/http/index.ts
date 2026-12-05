/**
 * HTTP comment adapter: a `CommentStore` that talks to the app which owns Postgres, over the
 * documented comment routes. See `docs/http-comment-store.md`.
 */

export {
  createHttpCommentStore,
  HttpCommentStoreError,
  type HttpCommentStore,
  type HttpCommentStoreOptions,
} from './comments.ts';
