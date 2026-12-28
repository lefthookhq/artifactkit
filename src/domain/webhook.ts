/**
 * Webhook subscriptions: what to send, to whom, and how long to keep trying.
 *
 * Delivery itself is a port (ADR 0003) — the reference implementation is in-process, and a Svix or
 * Hookdeck adapter replaces it without touching this file. What lives here is the part that is ours
 * whichever sender runs: the event catalogue, the filter, the signature string, the retry schedule,
 * and the SSRF rule for a URL a person typed.
 */

import { invalid } from './errors.ts';
import type { ArtifactEvent } from './artifact/artifact.ts';

/** Every kind a subscription may name. Anything not here is a typo, not a feature. */
/**
 * Only kinds something actually emits. A catalogue entry with no emitter is a broken promise: a
 * subscriber picks it, receives nothing, and has no way to tell a quiet week from a bug.
 */
export const EVENT_KINDS = [
  'artifact.created',
  'artifact.updated',
  'artifact.deleted',
  'artifact.version.published',
  'artifact.share.created',
  'artifact.share.revoked',
  'artifact.viewed',
  'artifact.state.changed',
  'artifact.data.changed',
  'artifact.asset.uploaded',
  'artifact.asset.deleted',
  'comment.thread.created',
  'comment.thread.resolved',
  'comment.created',
  'artifact.lead.captured',
  'artifact.share.protected',
  'artifact.visibility_changed',
  'comment.suggestion.accepted',
  'comment.suggestion.rejected',
  'comment.suggestion.stale',
] as const;

export type EventKind = (typeof EVENT_KINDS)[number];

/**
 * The domain event names are not the catalogue names: `artifact.published` is what the code emits,
 * `artifact.version.published` is what a consumer subscribes to. One function, so a rename cannot
 * leave half the system on the old word.
 */
export function kindOf(event: ArtifactEvent): EventKind {
  switch (event.type) {
    case 'artifact.published':
      return 'artifact.version.published';
    case 'artifact.updated':
      return 'artifact.updated';
    case 'artifact.shared':
      return 'artifact.share.created';
    case 'artifact.unshared':
      return 'artifact.share.revoked';
    case 'artifact.share.protected':
      return 'artifact.share.protected';
    case 'artifact.visibility_changed':
      return 'artifact.visibility_changed';
    case 'artifact.viewed':
      return 'artifact.viewed';
    case 'artifact.state.changed':
      return 'artifact.state.changed';
    case 'artifact.data.changed':
      return 'artifact.data.changed';
    case 'artifact.asset.uploaded':
      return 'artifact.asset.uploaded';
    case 'artifact.asset.deleted':
      return 'artifact.asset.deleted';
    case 'comment.thread.created':
      return 'comment.thread.created';
    case 'comment.thread.resolved':
      return 'comment.thread.resolved';
    case 'comment.created':
      return 'comment.created';
    case 'comment.suggestion.accepted':
    case 'comment.suggestion.rejected':
    case 'comment.suggestion.stale':
      return event.type;
    default:
      return 'artifact.updated';
  }
}

export interface Subscription {
  readonly id: string;
  readonly ownerId: string;
  readonly url: string;
  /** Shown once at creation; the sender signs with it, the consumer verifies with it. */
  readonly secret: string;
  /** Empty = every kind. */
  readonly kinds: readonly EventKind[];
  /** Empty = every artifact this owner has. */
  readonly artifactIds: readonly string[];
  readonly active: boolean;
  /** Last seq this subscription has been delivered, so a drain resumes where it stopped. */
  readonly cursor: number;
  readonly createdAt: string;
  /** Consecutive deliveries that ended in a dead letter; disabled at the threshold. */
  readonly consecutiveFailures: number;
  /**
   * The event currently being retried, if any. It lives on the subscription rather than in a worker's
   * memory, so a restart resumes the schedule instead of forgetting it.
   */
  readonly pending?: {
    readonly seq: number;
    readonly artifactId: string;
    readonly attempts: number;
    readonly nextAttemptAt: string;
    readonly lastError: string;
  } | undefined;
}

export interface DeadLetter {
  readonly subscriptionId: string;
  readonly seq: number;
  readonly kind: EventKind;
  readonly attempts: number;
  readonly lastError: string;
  readonly at: string;
}

export function matches(subscription: Subscription, artifactId: string, kind: EventKind): boolean {
  if (subscription.kinds.length > 0 && !subscription.kinds.includes(kind)) return false;
  if (subscription.artifactIds.length > 0 && !subscription.artifactIds.includes(artifactId)) return false;
  return true;
}

/** Hosts nobody may subscribe to: the server would be making requests on the subscriber's behalf. */
const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[::1\]|0\.0\.0\.0|.*\.internal$|.*\.local$)/i;

export function assertPublicHttpsUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid('A subscription URL must be an absolute URL', { url: raw });
  }
  if (url.protocol !== 'https:') throw invalid('A subscription URL must be https', { url: raw });
  if (PRIVATE_HOST.test(url.hostname)) throw invalid('A subscription URL may not point at a private address', { host: url.hostname });
  if (url.username !== '' || url.password !== '') throw invalid('A subscription URL may not carry credentials', {});
  return url.toString();
}

export function assertKinds(input: unknown): EventKind[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw invalid('kinds must be an array', {});
  for (const kind of input) {
    if (!EVENT_KINDS.includes(kind as EventKind)) throw invalid(`Unknown event kind: ${String(kind)}`, { kinds: EVENT_KINDS });
  }
  return [...new Set(input as EventKind[])];
}

/** Backoff between attempts, in seconds. The last value repeats until `maxAttempts` is spent. */
export const BACKOFF_SECONDS = [10, 60, 300, 1800, 7200] as const;

export function backoffSeconds(attempt: number): number {
  const index = Math.max(0, Math.min(attempt - 1, BACKOFF_SECONDS.length - 1));
  return BACKOFF_SECONDS[index] ?? 10;
}

/**
 * The signed string. A timestamp in the signature is what makes a replay detectable: a consumer
 * rejects anything older than a few minutes, and without it a captured body stays valid forever.
 */
export function signatureBase(timestamp: number, body: string): string {
  return `${timestamp}.${body}`;
}
