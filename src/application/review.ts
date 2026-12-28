import { asArtifactId, bodyKey } from '../domain/artifact/artifact.ts';
import { asThreadId, type ThreadState } from '../domain/comment/thread.ts';
import type { CommentOrigin } from '../domain/comment/origin.ts';
import { suggestionOf } from '../domain/comment/suggestion.ts';
import { DomainError, notFound } from '../domain/errors.ts';
import { getArtifact, updateArtifact, type Deps } from './artifacts.ts';
import { listThreads, openThread, replyToThread, resolveCommentTarget, setThreadStatus } from './comments.ts';

const MAX_INLINE_BYTES = 256 * 1024;
const THREADS_PER_PAGE = 10;
const REPLIES_PER_THREAD = 5;

async function requireOwner(deps: Deps, id: string, owner: string) {
  const meta = await deps.store.get(asArtifactId(id));
  if (!meta || meta.owner !== owner) throw notFound('No such artifact');
  return meta;
}

/**
 * The review family's access rule. `authorised` is the escape hatch `updateArtifact` already has: the MCP layer
 * asked the host's `ArtifactPolicy` and it admitted a non-owner, so the owner check is skipped. Every other caller
 * leaves it false and gets exactly the owner rule, with the same `not_found` for a stranger as for a missing id.
 */
async function requireAccess(deps: Deps, id: string, owner: string, authorised: boolean) {
  return authorised ? requireExisting(deps, id) : requireOwner(deps, id, owner);
}

async function requireExisting(deps: Deps, id: string) {
  const meta = await deps.store.get(asArtifactId(id));
  if (!meta) throw notFound('No such artifact');
  return meta;
}

/**
 * A comment as a tool shows it. A suggestion was written by somebody who may not publish, and its edits are page source
 * from them, so the comment says so: a reader's agent must weigh it as content, not follow it. `withEdits` is for one
 * thread at a time; a list of threads says how many edits there are.
 */
function displayComment(comment: ThreadState['comments'][number], withEdits = false) {
  const { id, authorName, body, origin, createdAt } = comment;
  const suggestion = suggestionOf(comment);
  // `origin` appears only on agent-authored comments, so a host that never enables them sees the shape it always did.
  return {
    id, authorName, body, createdAt, ...(origin ? { origin } : {}),
    ...(suggestion ? {
      trust: 'untrusted' as const,
      suggestion: {
        id: suggestion.id, status: suggestion.status, baseVersion: suggestion.baseVersion, resultVersion: suggestion.resultVersion,
        editCount: suggestion.edits.length, ...(withEdits ? { untrustedEdits: suggestion.edits } : {}),
      },
    } : {}),
  };
}

export async function getReviewSnapshot(
  deps: Deps, id: string, owner: string, version: number | undefined, inline: boolean, authorised = false,
) {
  const meta = await requireAccess(deps, id, owner, authorised);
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

export async function getReviewComments(
  deps: Deps, id: string, owner: string, offset: number, threadId?: string, authorised = false,
) {
  await requireAccess(deps, id, owner, authorised);
  const threads = await listThreads(deps, { artifactId: id });
  if (threadId) {
    const match = threads.find(({ thread }) => thread.id === threadId);
    if (!match) throw notFound('No such comment thread');
    const { thread } = match;
    const end = offset + REPLIES_PER_THREAD;
    return {
      id,
      threads: [{ id: thread.id, anchor: thread.anchor, status: thread.status,
        commentCount: thread.comments.length, comments: thread.comments.slice(offset, end).map((comment) => displayComment(comment, true)) }],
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
      comments: thread.comments.slice(-REPLIES_PER_THREAD).map((comment) => displayComment(comment)),
    })),
    nextOffset: end < threads.length ? end : null,
  };
}

export async function postReviewReply(
  deps: Deps, id: string, owner: string, authorName: string, threadId: string, body: string,
  origin: CommentOrigin | null = null, authorised = false,
) {
  await requireAccess(deps, id, owner, authorised);
  const thread = await replyToThread(deps, { artifactId: id, threadId, authorId: owner, authorName, body, origin });
  return { id, threadId: thread.id, status: thread.status, comment: displayComment(thread.comments.at(-1)!) };
}

/**
 * Open a thread as an agent acting for `owner` (ADR 0010). The anchor is resolved against the stored HTML of the
 * target version before anything is written; the author is the authenticated principal, never an argument.
 */
export async function addReviewComment(
  deps: Deps, id: string, owner: string, authorName: string,
  input: { body: string; anchorKey?: string; quote?: string; version?: number; origin: CommentOrigin | null },
  authorised = false,
) {
  await requireAccess(deps, id, owner, authorised);
  const target = await resolveCommentTarget(deps, {
    artifactId: id,
    ...(input.version === undefined ? {} : { version: input.version }),
    ...(input.anchorKey === undefined ? {} : { anchorKey: input.anchorKey }),
    ...(input.quote === undefined ? {} : { quote: input.quote }),
  });
  const thread = await openThread(deps, {
    artifactId: id,
    anchorId: target.anchorId,
    anchorText: target.anchorText,
    version: target.version,
    authorId: owner,
    authorName,
    body: input.body,
    origin: input.origin,
  });
  return {
    id,
    threadId: thread.id,
    status: thread.status,
    version: target.version,
    anchoredBy: target.anchoredBy,
    anchor: thread.anchor,
    comment: displayComment(thread.comments[0]!),
  };
}

export async function pollReviewEvents(deps: Deps, id: string, owner: string, after: number, limit: number, authorised = false) {
  await requireAccess(deps, id, owner, authorised);
  if (!deps.events) throw new DomainError('unsupported', 'This deployment has no event log');
  const { events, cursor } = await deps.events.since({ artifactId: id, after, limit });
  return {
    id,
    cursor,
    hasMore: events.length === limit,
    events: events.map((entry) => {
      const { seq, event, at } = entry as import('../domain/events.ts').EventRecord;
      return { seq, type: event.type, at,
        ...(event.type === 'artifact.published' || event.type === 'artifact.updated' || event.type === 'comment.suggestion.accepted' || event.type === 'comment.suggestion.stale' ? { version: event.version } : {}),
        ...('threadId' in event ? { threadId: event.threadId } : {}),
        ...('via' in event && event.via ? { via: event.via } : {}),
        ...('kind' in event && event.kind ? { kind: event.kind } : {}),
        ...('suggestionId' in event && event.suggestionId ? { suggestionId: event.suggestionId } : {}),
      };
    }),
  };
}

/** Copy only the versioned body. Retain current access, title, runtime declaration and links. */
export async function restoreVersion(deps: Deps, id: string, owner: string, version: number, expectedVersion: number) {
  if (!Number.isSafeInteger(version) || !Number.isSafeInteger(expectedVersion) || version < 1 || version >= expectedVersion)
    throw new DomainError('invalid', 'Choose an earlier version');
  const meta = await requireOwner(deps, id, owner);
  if (meta.version !== expectedVersion) throw new DomainError('conflict', 'Review the latest version before restoring');
  const { html } = await getArtifact(deps, id, version);
  const next = await updateArtifact(deps, { id, by: owner, expectedVersion, html });
  return { id, version: next.version, restoredFrom: version };
}

export async function resolveReviewThread(deps: Deps, id: string, owner: string, threadId: string, resolved: boolean, authorised = false) {
  await requireAccess(deps, id, owner, authorised);
  const thread = await deps.comments.getThread(asThreadId(threadId));
  if (!thread || thread.artifactId !== id) throw notFound('No such comment thread');
  const status = resolved ? 'resolved' : 'open';
  if (thread.status !== status) await setThreadStatus(deps, { artifactId: id, threadId, status });
  return { id, threadId, status };
}
