/**
 * CommentStore backed by another deployment's REST API: the app that owns Postgres keeps the
 * threads, and a host with no database of its own reads and writes them over HTTP.
 *
 * Technology-free by design: `fetch`, headers and URL building only — no framework types, no SDK,
 * no database driver. The routes are exactly the documented comment routes in `http/api.ts`:
 *
 *   GET   /api/artifacts/:id/comments        ThreadView[] (unwrapped to ThreadState[])
 *   POST  /api/artifacts/:id/comments        open a thread with its first comment
 *   POST  /api/comments/:threadId/replies    append a reply
 *   PATCH /api/comments/:threadId            resolve or reopen
 *
 * `putThread` is a reproduction of the state through those operations, not an upsert. Two writers
 * can therefore open the same thread twice or append the same reply twice; the docstring on
 * `putThread` says so, and the README repeats it.
 */

import type { AnchorRef } from '../../domain/anchor/binding.ts';
import { THREAD_ID_PATTERN, normalizeThread, type ThreadId, type ThreadState } from '../../domain/comment/thread.ts';
import type { CommentOrigin } from '../../domain/comment/origin.ts';
import { suggestionOf } from '../../domain/comment/suggestion.ts';
import { unsupported } from '../../domain/errors.ts';
import type { CommentStore, IdSource } from '../../ports/index.ts';

/** A non-2xx from the owning app. Carries the status and the body text, which is where the reason is. */
export class HttpCommentStoreError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(message: string, status: number, body: string) {
    super(message);
    this.name = 'HttpCommentStoreError';
    this.status = status;
    this.body = body;
  }
}

export interface HttpCommentStoreOptions {
  /** Origin (and optional path prefix) of the app that owns the threads, e.g. `https://artifacts.example.com`. */
  readonly baseUrl: string;
  /**
   * `fetch` implementation. Defaults to the global. Injectable so a Worker, a test and a CLI can
   * all use the same adapter without a polyfill.
   */
  readonly fetch?: typeof fetch;
  /**
   * Sent on every request. This is the only place credentials enter the adapter: e.g.
   * `{ authorization: 'Bearer …' }`. The adapter never invents a token and never reads the
   * environment.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Mints a local alias for a thread whose incoming id is not a valid `thr_…` value (a placeholder
   * from a host that never minted ids). Ordinary callers leave this out.
   */
  readonly idSource?: Pick<IdSource, 'threadId'>;
}

export interface HttpCommentStore extends CommentStore {
  /**
   * The port has no anchors argument; the owning app's list route accepts one. Passing the anchors
   * the current view reported gets each thread back bound/rebound/orphaned instead of orphaned.
   */
  listThreads(artifactId: string, options?: { readonly anchors?: readonly AnchorRef[] }): Promise<ThreadState[]>;
}

interface ThreadView {
  readonly thread: ThreadState;
  readonly binding?: unknown;
}

const encode = encodeURIComponent;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/**
 * Create a `CommentStore` that speaks the owning app's comment routes.
 *
 * The owning app authenticates the caller and attributes comments to that principal: the
 * `authorId`/`authorName` in a `ThreadState` handed to `putThread` are not sent, because the
 * documented create and reply bodies carry only `body` (plus the anchor on create, plus the declared
 * `origin` of an agent-authored comment, ADR 0010, only when there is one). Read threads
 * back from the app rather than trusting the local copy for author fields.
 */
export function createHttpCommentStore(options: HttpCommentStoreOptions): HttpCommentStore {
  const base = options.baseUrl.replace(/\/+$/, '');
  if (base.length === 0) throw new Error('createHttpCommentStore requires a baseUrl');

  const doFetch = options.fetch ?? globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('createHttpCommentStore needs a fetch implementation (pass options.fetch)');
  }

  const extraHeaders = options.headers ?? {};
  /** Server thread id → artifact id, learned from listings and writes. `getThread` needs it. */
  const artifactOf = new Map<string, string>();
  /** Caller's thread id → the owning app's thread id, when a create made them differ. */
  const remoteIdOf = new Map<string, string>();

  async function request(method: string, path: string, body?: Record<string, unknown>): Promise<unknown> {
    const headers: Record<string, string> = { accept: 'application/json', ...extraHeaders };
    if (body !== undefined) headers['content-type'] = 'application/json';

    const response = await doFetch(`${base}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    if (!response.ok) {
      // Read the text even on an error: the owning app puts the reason there ("unauthorized",
      // "That artifact belongs to someone else"), and dropping it turns a fixable failure into a
      // bare 401. Never fall back to an empty result.
      const text = await response.text().catch(() => '');
      throw new HttpCommentStoreError(
        `artifactkit comments: ${method} ${path} failed with ${response.status}${text ? `: ${text}` : ''}`,
        response.status,
        text,
      );
    }

    if (response.status === 204) return null;
    // Malformed JSON throws here (SyntaxError) rather than yielding a half-populated list.
    return response.json();
  }

  /** The list route answers `{ threads: ThreadView[] }`; the store's contract is ThreadState[]. */
  async function list(artifactId: string, anchors?: readonly AnchorRef[]): Promise<ThreadState[]> {
    const query = anchors === undefined ? '' : `?anchors=${encodeURIComponent(JSON.stringify(anchors))}`;
    const payload = await request('GET', `/api/artifacts/${encode(artifactId)}/comments${query}`);
    if (!isObject(payload) || !Array.isArray(payload.threads)) {
      throw new Error('artifactkit comments: the list route did not answer { threads: [] }');
    }

    return payload.threads.map((item: unknown) => {
      if (!isObject(item) || !isObject(item.thread)) {
        throw new Error('artifactkit comments: a list entry had no thread');
      }
      const thread = normalizeThread(item.thread as unknown as ThreadState);
      artifactOf.set(thread.id, thread.artifactId);
      return thread;
    });
  }

  async function find(artifactId: string, id: string): Promise<ThreadState | null> {
    const threads = await list(artifactId);
    return threads.find((thread) => thread.id === id) ?? null;
  }

  /** `origin` goes over only when present, so an owning app that predates ADR 0010 sees the body it always saw. */
  const withOrigin = (origin: CommentOrigin | null): { origin?: CommentOrigin } => (origin ? { origin } : {});

  async function reply(threadId: string, body: string, origin: CommentOrigin | null): Promise<void> {
    await request('POST', `/api/comments/${encode(threadId)}/replies`, { body, ...withOrigin(origin) });
  }

  async function setStatus(threadId: string, status: 'open' | 'resolved'): Promise<void> {
    await request('PATCH', `/api/comments/${encode(threadId)}`, { status });
  }

  return {
    async listThreads(artifactId, listOptions) {
      return list(artifactId, listOptions?.anchors);
    },

    /**
     * There is no documented `GET /api/comments/:id`, so a thread is found through its artifact's
     * listing. The artifact id is learned from `listThreads`/`putThread`; calling `getThread` for an
     * id the instance has never seen is a programming error and says so instead of answering null.
     */
    async getThread(id: ThreadId) {
      const remoteId = remoteIdOf.get(id) ?? id;
      const artifactId = artifactOf.get(remoteId) ?? artifactOf.get(id);
      if (artifactId === undefined) {
        throw new Error(
          `artifactkit comments: cannot resolve thread ${JSON.stringify(id)} without its artifact. ` +
            'Call listThreads(artifactId) or putThread(state) first, or read it through listThreads.',
        );
      }
      return find(artifactId, remoteId);
    },

    /**
     * Reproduce `state` on the owning app through create/reply/PATCH. NOT atomic and NOT an upsert:
     *
     * - unknown thread → POST create with the first comment (the app assigns the thread id)
     * - incoming has more comments → POST each missing reply in order
     * - status differs → PATCH it
     * - otherwise → nothing
     *
     * The core passes the full new state, so two concurrent writers can both believe they are the
     * one appending comment N+1 and the app will store two replies. The owning app deletes nothing
     * here: if the server already has more comments than `state`, this is a no-op, not a rollback.
     * Comment bodies already on the server are never edited, because no documented route edits one.
     */
    async putThread(state) {
      const localId = state.id as string;
      if (!THREAD_ID_PATTERN.test(localId) && options.idSource && !remoteIdOf.has(localId)) {
        // A placeholder id is not usable in a URL. Mint a valid one to look up under, then replace
        // it with the id the owning app returns when the create lands.
        remoteIdOf.set(localId, options.idSource.threadId());
      }
      const remoteId = remoteIdOf.get(localId) ?? localId;
      const existing = await find(state.artifactId, remoteId);
      // The comment routes carry words, not patches or their outcome. Propose and decide on the app that owns the
      // threads, through its suggestion routes; sending one from here would post its reason as an ordinary comment.
      const known = new Map((existing?.comments ?? []).map((comment) => [comment.id, JSON.stringify(suggestionOf(comment))]));
      if (state.comments.some((comment) => suggestionOf(comment) !== null && known.get(comment.id) !== JSON.stringify(suggestionOf(comment)))) {
        throw unsupported('The HTTP comment store cannot write suggestions: use the owning app\'s suggestion routes');
      }

      if (!existing) {
        const first = state.comments[0];
        if (!first) throw new Error('artifactkit comments: a thread needs at least one comment to open');

        const payload = await request('POST', `/api/artifacts/${encode(state.artifactId)}/comments`, {
          body: first.body,
          anchorId: state.anchor.anchorId,
          anchorText: state.anchor.anchorText,
          version: state.anchor.version,
          ...withOrigin(first.origin),
        });
        const created = asThread(payload);
        remoteIdOf.set(localId, created.id);
        artifactOf.set(created.id, created.artifactId);

        // The create route takes one comment; the rest of the state goes over as replies, in order.
        for (const comment of state.comments.slice(1)) await reply(created.id, comment.body, comment.origin);
        if (state.status === 'resolved') await setStatus(created.id, 'resolved');
        return;
      }

      let status = existing.status;
      if (state.comments.length > existing.comments.length) {
        // Replies are refused on a resolved thread; reopen first, then apply the final status.
        if (status === 'resolved') {
          await setStatus(remoteId, 'open');
          status = 'open';
        }
        for (const comment of state.comments.slice(existing.comments.length)) {
          await reply(remoteId, comment.body, comment.origin);
        }
      }
      if (state.status !== status) await setStatus(remoteId, state.status);
    },
  };
}

function asThread(payload: unknown): ThreadState {
  if (!isObject(payload) || typeof payload.id !== 'string' || !Array.isArray(payload.comments)) {
    throw new Error('artifactkit comments: the create route did not answer a thread');
  }
  return normalizeThread(payload as unknown as ThreadState);
}
