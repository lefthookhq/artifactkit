/**
 * Comment use cases. The store keeps threads; the *binding* of a thread to a block is computed per
 * read, because only the client knows the anchors of the version being displayed.
 */

import { CommentThread, asThreadId, type ThreadState } from '../domain/comment/thread.ts';
import { bindAnchor, type AnchorRef, type Binding } from '../domain/anchor/binding.ts';
import { notFound } from '../domain/errors.ts';
import { asArtifactId } from '../domain/artifact/artifact.ts';
import { commitMutation } from './events.ts';
import type { Deps } from './artifacts.ts';

export interface ThreadView {
  readonly thread: ThreadState;
  readonly binding: Binding;
}

export async function openThread(
  deps: Deps,
  input: {
    artifactId: string;
    anchorId: string | null;
    anchorText: string | null;
    version: number;
    authorId: string | null;
    authorName: string;
    body: string;
  },
): Promise<ThreadState> {
  const artifactId = asArtifactId(input.artifactId);
  const meta = await deps.store.get(artifactId);
  if (!meta) throw notFound('No such artifact', { id: input.artifactId });

  const thread = CommentThread.open({
    id: deps.runtime.ids.threadId(),
    artifactId,
    anchor: { anchorId: input.anchorId, anchorText: input.anchorText, version: input.version },
    comment: { authorId: input.authorId, authorName: input.authorName, body: input.body },
    now: deps.runtime.now(),
  });
  await commitMutation(deps.comments, deps.runtime.events, [
    { type: 'comment.thread.created', id: artifactId, threadId: thread.state.id, by: input.authorId ?? input.authorName },
  ], (options) => deps.comments.putThread(thread.state, options));
  return thread.state;
}

export async function replyToThread(
  deps: Deps,
  input: { threadId: string; authorId: string | null; authorName: string; body: string; artifactId?: string },
): Promise<ThreadState> {
  const thread = await load(deps, input.threadId, input.artifactId);
  thread.reply({ authorId: input.authorId, authorName: input.authorName, body: input.body, now: deps.runtime.now() });
  await commitMutation(deps.comments, deps.runtime.events, [
    {
      type: 'comment.created',
      id: asArtifactId(thread.state.artifactId),
      threadId: thread.state.id,
      by: input.authorId ?? input.authorName,
    },
  ], (options) => deps.comments.putThread(thread.state, options));
  return thread.state;
}

export async function setThreadStatus(
  deps: Deps,
  input: { threadId: string; status: 'open' | 'resolved'; artifactId?: string },
): Promise<ThreadState> {
  const thread = await load(deps, input.threadId, input.artifactId);
  if (input.status === 'resolved') thread.resolve({ now: deps.runtime.now() });
  else thread.reopen();
  await commitMutation(deps.comments, deps.runtime.events, [
    {
      type: 'comment.thread.resolved',
      id: asArtifactId(thread.state.artifactId),
      threadId: thread.state.id,
      by: 'system',
      ...(input.status === 'open' ? { re: true } : {}),
    },
  ], (options) => deps.comments.putThread(thread.state, options));
  return thread.state;
}

/**
 * Threads for one artifact, each bound against the anchors the *current* view reported. Pass `null`
 * for anchors when the caller has none (a plain API read): every anchored thread then reports as
 * orphaned rather than pretending to be bound.
 */
export async function listThreads(
  deps: Deps,
  input: { artifactId: string; anchors?: readonly AnchorRef[] | null },
): Promise<ThreadView[]> {
  const threads = await deps.comments.listThreads(input.artifactId);
  const anchors = input.anchors ?? null;
  return threads.map((thread) => ({
    thread,
    binding:
      anchors === null
        ? thread.anchor.anchorId === null
          ? { status: 'document' as const }
          : { status: 'orphaned' as const, reason: 'anchors not supplied', quote: thread.anchor.anchorText }
        : bindAnchor(thread.anchor, anchors),
  }));
}

/**
 * `artifactId` is the artifact whose door the caller came through: a thread of another artifact is the same
 * `not_found` as one that does not exist, so a right to comment on A is never a right to touch B's threads.
 */
async function load(deps: Deps, id: string, artifactId?: string): Promise<CommentThread> {
  const state = await deps.comments.getThread(asThreadId(id));
  if (!state || (artifactId !== undefined && state.artifactId !== artifactId)) throw notFound('No such comment thread', { id });
  return CommentThread.rehydrate(state);
}
