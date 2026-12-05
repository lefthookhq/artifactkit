import { asArtifactId, bodyKey } from '../domain/artifact/artifact.ts';
import type { ThreadState } from '../domain/comment/thread.ts';
import { DomainError, notFound } from '../domain/errors.ts';
import type { Deps } from './artifacts.ts';
import { listThreads, replyToThread } from './comments.ts';

const MAX_INLINE_BYTES = 256 * 1024;
const THREADS_PER_PAGE = 10;
const REPLIES_PER_THREAD = 5;

async function requireOwner(deps: Deps, id: string, owner: string) {
  const meta = await deps.store.get(asArtifactId(id));
  if (!meta || meta.owner !== owner) throw notFound('No such artifact');
  return meta;
}

function displayComment({ id, authorName, body, createdAt }: ThreadState['comments'][number]) {
  return { id, authorName, body, createdAt };
}

export async function getReviewSnapshot(deps: Deps, id: string, owner: string, version: number | undefined, inline: boolean) {
  const meta = await requireOwner(deps, id, owner);
  const selected = version ?? meta.version;
  const revision = meta.versions.find((entry) => entry.version === selected);
  if (!revision) throw notFound('No such artifact version');
  const fits = revision.bytes <= MAX_INLINE_BYTES;
  const html = inline && fits ? await deps.bodies.get(bodyKey(meta.id, selected)) : null;
  if (inline && fits && html === null) throw notFound('No such artifact version');
  return {
    summary: { id, title: meta.title, description: meta.description, version: selected, previewAvailable: fits },
    html,
  };
}

export async function getReviewComments(deps: Deps, id: string, owner: string, offset: number, threadId?: string) {
  await requireOwner(deps, id, owner);
  const threads = await listThreads(deps, { artifactId: id });
  if (threadId) {
    const match = threads.find(({ thread }) => thread.id === threadId);
    if (!match) throw notFound('No such comment thread');
    const { thread } = match;
    const end = offset + REPLIES_PER_THREAD;
    return {
      id,
      threads: [{ id: thread.id, anchor: thread.anchor, status: thread.status,
        commentCount: thread.comments.length, comments: thread.comments.slice(offset, end).map(displayComment) }],
      nextOffset: end < thread.comments.length ? end : null,
    };
  }
  const end = offset + THREADS_PER_PAGE;
  return {
    id,
    threads: threads.slice(offset, end).map(({ thread }) => ({
      id: thread.id,
      anchor: thread.anchor,
      status: thread.status,
      commentCount: thread.comments.length,
      comments: thread.comments.slice(-REPLIES_PER_THREAD).map(displayComment),
    })),
    nextOffset: end < threads.length ? end : null,
  };
}

export async function postReviewReply(
  deps: Deps, id: string, owner: string, authorName: string, threadId: string, body: string,
) {
  await requireOwner(deps, id, owner);
  const thread = await replyToThread(deps, { artifactId: id, threadId, authorId: owner, authorName, body });
  return { id, threadId: thread.id, status: thread.status, comment: displayComment(thread.comments.at(-1)!) };
}

export async function pollReviewEvents(deps: Deps, id: string, owner: string, after: number, limit: number) {
  await requireOwner(deps, id, owner);
  if (!deps.events) throw new DomainError('unsupported', 'This deployment has no event log');
  const { events, cursor } = await deps.events.since({ artifactId: id, after, limit });
  return {
    id,
    cursor,
    hasMore: events.length === limit,
    events: events.map((entry) => {
      const { seq, event, at } = entry as import('../domain/events.ts').EventRecord;
      return { seq, type: event.type, at,
        ...(event.type === 'artifact.published' || event.type === 'artifact.updated' ? { version: event.version } : {}),
        ...('threadId' in event ? { threadId: event.threadId } : {}),
      };
    }),
  };
}
