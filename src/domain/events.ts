/**
 * The event log: what happened, in order, per artifact.
 *
 * Every mutation already produces an `ArtifactEvent` (published to an `EventSink`). This makes those
 * events durable and readable by sequence number, which is the primitive behind two things:
 *
 *   - a session or a page asking "what has happened since seq 812?" (`GET …/events?after=812`), with
 *     no subscriber and no websocket;
 *   - the outbox any webhook sender reads (ADR 0003), which is why delivery can be swapped for Svix
 *     without losing events that happened while nothing was listening.
 *
 * `seq` is global and monotonic, not per artifact: a subscriber holding one cursor can read several
 * artifacts in order, and a gap in a single artifact's numbers is normal.
 */

import type { ArtifactEvent } from './artifact/artifact.ts';

export interface EventRecord {
  readonly seq: number;
  readonly artifactId: string;
  readonly event: ArtifactEvent;
  readonly at: string;
}

/** The input to an append: the log assigns `seq`. */
export type NewEventRecord = Omit<EventRecord, 'seq'>;

export const DEFAULT_EVENT_LIMIT = 100;
export const MAX_EVENT_LIMIT = 500;

export function clampLimit(value: unknown, fallback = DEFAULT_EVENT_LIMIT): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.floor(parsed), MAX_EVENT_LIMIT);
}

export function parseCursor(value: unknown): number {
  const parsed = Number(value);
  // A malformed cursor reads from the beginning rather than from an arbitrary place: the caller asked
  // for "everything since X" and X is not a number, so the honest answer is everything we have.
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.floor(parsed);
}
