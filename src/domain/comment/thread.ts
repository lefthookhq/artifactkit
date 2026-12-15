/**
 * CommentThread aggregate. A thread belongs to an artifact version and an anchor, carries an ordered
 * list of comments, and has exactly two states. Reply and resolve rules live here so every adapter
 * (Postgres, memory, whatever comes next) inherits the same invariants.
 */

import { conflict, invalid } from '../errors.ts';
import type { ThreadAnchor } from '../anchor/binding.ts';
import { readOrigin, validateOrigin, type CommentOrigin } from './origin.ts';

export type ThreadId = string & { readonly __brand: 'ThreadId' };
export const THREAD_ID_PATTERN = /^thr_[a-z0-9]{16}$/;

export function asThreadId(value: string): ThreadId {
  if (!THREAD_ID_PATTERN.test(value)) throw invalid(`Not a thread id: ${JSON.stringify(value)}`, { value });
  return value as ThreadId;
}

export interface CommentEntry {
  readonly id: string;
  readonly authorId: string | null;
  readonly authorName: string;
  readonly body: string;
  /** Declared provenance (ADR 0010). `null` for a human comment, and for every comment stored before origins existed. */
  readonly origin: CommentOrigin | null;
  readonly createdAt: string;
}

export interface ThreadState {
  readonly id: ThreadId;
  readonly artifactId: string;
  readonly anchor: ThreadAnchor;
  readonly status: 'open' | 'resolved';
  readonly comments: readonly CommentEntry[];
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export const MAX_COMMENT_CHARS = 4000;

export class CommentThread {
  readonly id: ThreadId;
  #state: ThreadState;

  private constructor(state: ThreadState) {
    this.id = state.id;
    this.#state = state;
  }

  static open(input: {
    id: ThreadId;
    artifactId: string;
    anchor: ThreadAnchor;
    comment: { authorId: string | null; authorName: string; body: string; origin?: CommentOrigin | null };
    now: Date;
  }): CommentThread {
    const createdAt = input.now.toISOString();
    return new CommentThread({
      id: input.id,
      artifactId: input.artifactId,
      anchor: input.anchor,
      status: 'open',
      comments: [{ id: `${input.id}_c1`, ...validComment(input.comment), createdAt }],
      createdAt,
      resolvedAt: null,
    });
  }

  static rehydrate(state: ThreadState): CommentThread {
    if (state.comments.length === 0) throw invalid('A thread must have at least one comment', { id: state.id });
    return new CommentThread(normalizeThread(state));
  }

  get state(): ThreadState {
    return this.#state;
  }

  get status(): 'open' | 'resolved' {
    return this.#state.status;
  }

  reply(input: {
    authorId: string | null;
    authorName: string;
    body: string;
    origin?: CommentOrigin | null;
    now: Date;
  }): CommentEntry {
    // Resolved threads are a closed conversation: reopening is explicit, and shows up as an action.
    if (this.#state.status === 'resolved') {
      throw conflict('This thread is resolved; reopen it before replying', { id: this.#state.id });
    }
    const entry: CommentEntry = {
      id: `${this.#state.id}_c${this.#state.comments.length + 1}`,
      ...validComment(input),
      createdAt: input.now.toISOString(),
    };
    this.#state = { ...this.#state, comments: [...this.#state.comments, entry] };
    return entry;
  }

  resolve(input: { now: Date }): void {
    if (this.#state.status === 'resolved') return;
    this.#state = { ...this.#state, status: 'resolved', resolvedAt: input.now.toISOString() };
  }

  reopen(): void {
    if (this.#state.status === 'open') return;
    this.#state = { ...this.#state, status: 'open', resolvedAt: null };
  }
}

/**
 * Stores written before ADR 0010 hold comments with no `origin` key. Read them as human (`null`) so every
 * consumer sees one shape. Idempotent, and returns the same object when nothing needs filling in.
 */
export function normalizeThread(state: ThreadState): ThreadState {
  if (state.comments.every((c) => c.origin !== undefined)) return state;
  return { ...state, comments: state.comments.map((c) => ({ ...c, origin: readOrigin(c.origin) })) };
}

function validComment(input: { authorId: string | null; authorName: string; body: string; origin?: CommentOrigin | null }): {
  authorId: string | null;
  authorName: string;
  body: string;
  origin: CommentOrigin | null;
} {
  const authorId = input.authorId;
  const body = input.body.trim();
  if (body.length === 0) throw invalid('A comment cannot be empty');
  if (body.length > MAX_COMMENT_CHARS) throw invalid(`A comment is limited to ${MAX_COMMENT_CHARS} characters`);
  const authorName = input.authorName.trim();
  if (authorName.length === 0) throw invalid('A comment needs an author name');
  return { authorId, authorName, body, origin: validateOrigin(input.origin) };
}
