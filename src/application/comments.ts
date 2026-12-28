/**
 * Comment use cases. The store keeps threads; the *binding* of a thread to a block is computed per
 * read, because only the client knows the anchors of the version being displayed.
 */

import { CommentThread, asThreadId, normalizeThread, type ThreadState } from '../domain/comment/thread.ts';
import type { CommentOrigin } from '../domain/comment/origin.ts';
import { bindAnchor, type AnchorRef, type Binding } from '../domain/anchor/binding.ts';
import { anchorNotFound, invalid, notFound } from '../domain/errors.ts';
import { extractAnchorKeys, findQuoteAnchor, resolveKeyAnchor, MAX_KEYS_IN_ERROR, MAX_QUOTE_CHARS } from '../domain/anchor/keys.ts';
import { asArtifactId, bodyKey } from '../domain/artifact/artifact.ts';
import { commitMutation } from './events.ts';
import { withCurrentSuggestions } from './suggestions.ts';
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
    /** Declared provenance (ADR 0010). Carried and shown, never used to authorize. */
    origin?: CommentOrigin | null;
  },
): Promise<ThreadState> {
  const artifactId = asArtifactId(input.artifactId);
  const meta = await deps.store.get(artifactId);
  if (!meta) throw notFound('No such artifact', { id: input.artifactId });

  const thread = CommentThread.open({
    id: deps.runtime.ids.threadId(),
    artifactId,
    anchor: { anchorId: input.anchorId, anchorText: input.anchorText, version: input.version },
    comment: { authorId: input.authorId, authorName: input.authorName, body: input.body, origin: input.origin ?? null },
    now: deps.runtime.now(),
  });
  await commitMutation(deps.comments, deps.runtime.events, [
    { type: 'comment.thread.created', id: artifactId, threadId: thread.state.id, by: input.authorId ?? input.authorName, ...via(thread.state.comments[0]?.origin) },
  ], (options) => deps.comments.putThread(thread.state, options));
  return thread.state;
}

export async function replyToThread(
  deps: Deps,
  input: {
    threadId: string;
    authorId: string | null;
    authorName: string;
    body: string;
    artifactId?: string;
    /** Declared provenance (ADR 0010). Carried and shown, never used to authorize. */
    origin?: CommentOrigin | null;
  },
): Promise<ThreadState> {
  const thread = await load(deps, input.threadId, input.artifactId);
  const entry = thread.reply({
    authorId: input.authorId,
    authorName: input.authorName,
    body: input.body,
    origin: input.origin ?? null,
    now: deps.runtime.now(),
  });
  await commitMutation(deps.comments, deps.runtime.events, [
    {
      type: 'comment.created',
      id: asArtifactId(thread.state.artifactId),
      threadId: thread.state.id,
      by: input.authorId ?? input.authorName,
      ...via(entry.origin),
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
  const threads = await withCurrentSuggestions(deps, input.artifactId, (await deps.comments.listThreads(input.artifactId)).map(normalizeThread));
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

/** `via: 'agent'` on an event when the comment carries a declared origin, so feeds can tell without reading it. */
const via = (origin: CommentOrigin | null | undefined): { via?: 'agent' } => (origin ? { via: 'agent' } : {});

export interface ResolvedCommentTarget {
  readonly version: number;
  readonly anchorId: string | null;
  readonly anchorText: string | null;
  /** How the thread is pinned: to a keyed element, to a text block, to a quote with no block found, or to the page. */
  readonly anchoredBy: 'key' | 'quote' | 'quote_unmatched' | 'document';
}

/**
 * Work out where an agent's comment goes, reading the stored HTML of the target version, BEFORE anything
 * is written (ADR 0010):
 *
 *   anchorKey  → must exist as a `data-artifact-key` in that version, else `anchor_not_found` with the keys
 *                that do exist (capped), because an agent that guessed a key needs the list;
 *   quote only → a text anchor. It binds when a text block of the version holds the quote; when none does it
 *                is still written, flagged `quote_unmatched`, and will show as orphaned like any text anchor;
 *   neither    → a document thread.
 *
 * `version` defaults to the latest. Authorization is the caller's job; this only reads.
 */
export async function resolveCommentTarget(
  deps: Deps,
  input: { artifactId: string; version?: number; anchorKey?: string; quote?: string },
): Promise<ResolvedCommentTarget> {
  const artifactId = asArtifactId(input.artifactId);
  const meta = await deps.store.get(artifactId);
  if (!meta) throw notFound('No such artifact', { id: input.artifactId });
  const version = input.version ?? meta.version;
  if (!Number.isSafeInteger(version) || !meta.versions.some((entry) => entry.version === version)) {
    throw notFound('No such artifact version', { id: input.artifactId, version });
  }

  const quote = input.quote === undefined ? undefined : input.quote.replace(/\s+/g, ' ').trim();
  if (quote !== undefined) {
    if (quote === '') throw invalid('quote cannot be empty');
    if ([...quote].length > MAX_QUOTE_CHARS) throw invalid(`quote is limited to ${MAX_QUOTE_CHARS} characters`);
  }
  if (input.anchorKey === undefined && quote === undefined) {
    return { version, anchorId: null, anchorText: null, anchoredBy: 'document' };
  }

  const html = await deps.bodies.get(bodyKey(artifactId, version));
  if (html === null) throw notFound('No such artifact version', { id: input.artifactId, version });

  if (input.anchorKey !== undefined) {
    const keys = extractAnchorKeys(html);
    const found = keys.find((entry) => entry.key === input.anchorKey);
    if (!found) {
      throw anchorNotFound(`No element with data-artifact-key ${JSON.stringify(input.anchorKey)} in version ${version}`, {
        anchorKey: input.anchorKey,
        version,
        existingKeys: keys.slice(0, MAX_KEYS_IN_ERROR).map((entry) => entry.key),
        totalKeys: keys.length,
      });
    }
    const resolved = resolveKeyAnchor(html, found.key);
    if (!resolved) {
      throw anchorNotFound(`The element with data-artifact-key ${JSON.stringify(input.anchorKey)} has no visible content to pin a comment to`, {
        anchorKey: input.anchorKey, version, existingKeys: keys.slice(0, MAX_KEYS_IN_ERROR).map((entry) => entry.key), totalKeys: keys.length,
      });
    }
    // The picker's own id and label, so the thread binds in the stock viewer; the label also lets other binders rebind by text.
    return { version, anchorId: resolved.anchorId, anchorText: quote ?? resolved.text, anchoredBy: 'key' };
  }

  const block = findQuoteAnchor(html, quote as string);
  return block
    ? { version, anchorId: block.anchorId, anchorText: block.text, anchoredBy: 'quote' }
    : {
        version,
        anchorId: `text:${contentHash(quote as string)}:1`,
        anchorText: quote as string,
        anchoredBy: 'quote_unmatched',
      };
}

/** A stable placeholder id for a quote that matched no block: kind `text` matches nothing, so it orphans honestly. */
function contentHash(value: string): string {
  let hash = 5381;
  for (const ch of value.slice(0, 80)) hash = ((hash << 5) + hash + ch.charCodeAt(0)) | 0;
  return (hash >>> 0).toString(36);
}
