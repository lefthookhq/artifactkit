# Comments in an app that owns Postgres

`@artifactkitdev/core/adapters/http` provides `createHttpCommentStore`, a `CommentStore` that keeps
threads in a deployment which already owns Postgres, over that deployment's documented REST routes.
The kit's comment store is a port, so a host can swap storage without touching the use cases.

## When to use it

Use it when **one app owns the comments database**, and the process you are wiring has no database
of its own:

- an existing MCP server that publishes and serves artifacts but keeps no Postgres connection;
- a CLI or worker that reads threads from the same deployment;
- a second service that must not be given the database credentials.

Do not use it to make two apps co-own threads. The owning app is the only writer of record: it
assigns thread ids and comment authors from the authenticated principal. This adapter reproduces
state through the app's routes; it does not replicate a database.

```ts
import { createHttpCommentStore } from '@artifactkitdev/core/adapters/http';
import { nodeRuntime } from '@artifactkitdev/core';

const comments = createHttpCommentStore({
  baseUrl: 'https://artifacts.example.com',
  // Optional; defaults to the global fetch.
  fetch: globalThis.fetch,
  // Caller-supplied only. The adapter never invents a credential or reads the environment.
  headers: { authorization: `Bearer ${process.env.ARTIFACTKIT_TOKEN}` },
});

const deps = {
  store: /* this deployment's own artifact store */,
  bodies: /* … */,
  comments,
  runtime: nodeRuntime({ secret: process.env.ARTIFACTKIT_SECRET! }),
};
```

For a Worker or a test, pass that runtime's `fetch`. `idSource` is only for hosts that hand a
placeholder thread id rather than a `thr_…` value; ordinary callers leave it out.

## The route contract

The adapter speaks exactly these routes, all documented in `src/http/api.ts` and the OpenAPI
document at `/openapi.json`:

| Call | Route | Body | Answer |
|---|---|---|---|
| `listThreads(artifactId)` | `GET /api/artifacts/:id/comments` | — | `{ threads: ThreadView[] }`; the adapter unwraps `thread` |
| `listThreads(artifactId, { anchors })` | `GET /api/artifacts/:id/comments?anchors=[…]` | — | same, with each thread bound against the anchors |
| open a thread (`putThread` on an unknown id) | `POST /api/artifacts/:id/comments` | `{ body, anchorId, anchorText, version, origin? }` | `ThreadState` (201) |
| reply (`putThread` with new comments) | `POST /api/comments/:threadId/replies` | `{ body, origin? }` | `ThreadState` (201) |
| resolve / reopen (`putThread` with a new status) | `PATCH /api/comments/:threadId` | `{ status }` | `ThreadState` |

The list route answers `ThreadView` objects (`{ thread, binding }`) because binding depends on the
anchors of the version being displayed. `CommentStore.listThreads` returns `ThreadState[]`, so the
adapter unwraps `thread`. Every non-2xx throws an `HttpCommentStoreError` carrying `status` and the
response `body` text; malformed JSON throws too. A wrong token therefore never looks like "no
comments".

## `putThread` is not atomic

The core calls `putThread` with the **full new state**. The adapter expresses that state through the
routes above, not as an upsert:

1. unknown thread → `POST` it with its first comment (the app assigns the id);
2. incoming state has more comments than the app returned → `POST` each missing reply, in order
   (reopening first if the app's thread is resolved and a reply is needed);
3. status differs → `PATCH` it;
4. otherwise → nothing.

Two concurrent writers can therefore both observe "N comments", both append comment N+1, and the
owning app will store both replies. This is the documented cost of a store built on routes that
have no compare-and-set. If you need one reply to win, serialise the writers or put them in the
app that owns the database.

The same reproduction cannot roll anything back: if the app already has more comments than the
incoming state, `putThread` is a no-op rather than a delete, and comment bodies already stored are
never edited.

## Known limits

- **`getThread(id)` needs the artifact.** There is no documented `GET /api/comments/:id`, so the
  adapter finds a thread through its artifact's listing. It learns the artifact from
  `listThreads(artifactId)` or `putThread(state)`; asking for a thread this adapter has never seen
  throws an explanatory error instead of returning `null`.
- **Ids come from the owning app.** A thread created here gets the app's thread id (not the id the
  caller minted); the adapter remembers the mapping for the lifetime of the instance so a later
  `getThread` on the caller's id resolves. A restart loses that alias.
- **Suggestions are refused.** The comment routes this adapter writes through have no field for a [suggested
  edit](comments.md#suggested-edits), so saving one throws `unsupported` instead of storing the comment without its patch.
- **Origin is optional, and the owning app must accept it.** `origin` (ADR 0010, the declared provenance of an
  agent-authored comment) is sent only when the comment has one, so an app that predates it sees the bodies it
  always saw. An app that ignores the field stores the comment without it, and the list route then reads back
  `origin: null`. The stock routes in `http/api.ts` do not accept it; see
  [Agent-authored comments](comments.md#agent-authored-comments).
- **Authors come from the owning app.** Create and reply bodies carry only `body` (and `origin`); the app records
  the authenticated principal. Read threads back from the app rather than trusting the local copy's
  `authorId`/`authorName`.
- **No deletion.** `CommentStore` has no remove operation, and this adapter has no route for one.
