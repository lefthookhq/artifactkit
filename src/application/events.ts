/**
 * The event service: two things a caller needs, and one that only the browser needs.
 *
 *   append  — turn domain events into log records (this is what `EventSink` is wired to, so every
 *             mutation is recorded without each use case knowing about the log);
 *   since   — read what happened after a cursor;
 *   waitFor — long-poll: hold the request until something arrives or the budget runs out. That is the
 *             whole subscription mechanism for a page or a shelling session, with no socket.
 */

import { clampLimit, parseCursor, type EventRecord, type NewEventRecord } from '../domain/events.ts';
import type { ArtifactEvent } from '../domain/artifact/artifact.ts';
import type { Clock, EventLog, EventSink } from '../ports/index.ts';

export interface EventDeps {
  readonly log: EventLog;
  readonly clock: Clock;
  /** Optional fan-out to telemetry: the log is the record, this is the stream of "it happened now". */
  readonly downstream?: EventSink;
  /** Called when the downstream sink throws. Default: swallowed, because telemetry must not fail a publish. */
  readonly onDownstreamError?: (error: unknown) => void;
  readonly pollMs?: number;
}

export interface SinceInput {
  readonly artifactId: string;
  readonly after: unknown;
  readonly limit?: unknown;
}

export interface EventService extends EventSink {
  since(input: SinceInput): Promise<{ events: EventRecord[]; cursor: number }>;
  /** Same as `since`, but polls until at least one record exists or `timeoutMs` elapses. */
  waitFor(input: SinceInput & { readonly timeoutMs: number }): Promise<{ events: EventRecord[]; cursor: number }>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createEventService(deps: EventDeps): EventService {
  const pollMs = deps.pollMs ?? 1000;

  const toRecords = (events: readonly ArtifactEvent[]): NewEventRecord[] =>
    events.map((event) => ({
      artifactId: String((event as { id: string }).id),
      event,
      at: deps.clock.now().toISOString(),
    }));

  const since = async ({ artifactId, after, limit }: SinceInput) => {
    const events = await deps.log.since(artifactId, parseCursor(after), clampLimit(limit));
    return { events, cursor: events.at(-1)?.seq ?? parseCursor(after) };
  };

  return {
    async publish(events) {
      if (events.length === 0) return;
      await deps.log.append(toRecords(events));
      // Downstream runs after the durable write and never fails the publish: the record is the
      // contract, telemetry is a side channel. A log outage still rejects — that one did lose data.
      if (deps.downstream) {
        try {
          await deps.downstream.publish(events);
        } catch (error) {
          deps.onDownstreamError?.(error);
        }
      }
    },

    since,

    async waitFor({ timeoutMs, ...input }) {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      // Always read once before waiting: a caller passing `after` that is already current should get
      // an immediate empty answer when the budget is 0, not a sleep.
      for (;;) {
        const result = await since(input);
        if (result.events.length > 0) return result;
        if (Date.now() + pollMs > deadline) return result;
        await sleep(Math.min(pollMs, deadline - Date.now()));
      }
    },
  };
}
