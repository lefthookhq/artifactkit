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
import { unsupported } from '../domain/errors.ts';
import type { Deps } from './artifacts.ts';
import type { ArtifactEvent } from '../domain/artifact/artifact.ts';
import type { Clock, EventLog, EventSink, MutationOptions, MutationStore } from '../ports/index.ts';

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

export interface ActivityReader {
  available?(): Promise<boolean>;
  since(input: SinceInput): Promise<{ events: unknown[]; cursor: number }>;
  waitFor?(input: SinceInput & { readonly timeoutMs: number }): Promise<{ events: unknown[]; cursor: number }>;
}

export interface EventService extends EventSink, ActivityReader {
  available?(): Promise<boolean>;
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
    if (await deps.log.available?.() === false) throw unsupported('The installed store does not support live activity');
    const events = await deps.log.since(artifactId, parseCursor(after), clampLimit(limit));
    return { events, cursor: events.at(-1)?.seq ?? parseCursor(after) };
  };

  return {
    ...(deps.log.available && { available: () => deps.log.available!() }),
    async publish(events, recordedIn) {
      if (events.length === 0) return;
      // A previous schema can still store artifacts and emit telemetry. Probe failures and
      // append failures on an installed outbox still reject rather than losing a live event.
      if (recordedIn !== deps.log && await deps.log.available?.() !== false) {
        await deps.log.append(toRecords(events));
        recordedIn ??= deps.log;
      }
      // Downstream runs after the durable write and never fails the publish: the record is the
      // contract, telemetry is a side channel. A log outage still rejects — that one did lose data.
      if (deps.downstream) {
        try {
          await deps.downstream.publish(events, recordedIn);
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

/** Carry the same domain events through the store's transaction when it has an outbox.
 * A CAS miss publishes nothing. Other adapters retain write-then-publish semantics.
 */
export async function commitMutation<T>(
  store: MutationStore, sink: EventSink | undefined, events: readonly ArtifactEvent[],
  write: (options: MutationOptions) => Promise<T>,
): Promise<T> {
  const log = events.length ? await store.mutationLog?.() : undefined;
  const result = await write(log ? { events } : {});
  if (result !== false && events.length) await sink?.publish(events, log);
  return result;
}

/** Compose a stock host's reader and writer over the same log, preserving custom telemetry. */
export function withDefaultActivity(deps: Deps): Deps {
  if (deps.events || !deps.store.defaultEventLog) return deps;
  const log = deps.store.defaultEventLog;
  const runtime = deps.runtime;
  const reader = createEventService({ log, clock: runtime });
  const events: EventSink = {
    async publish(batch, recordedIn) {
      await reader.publish(batch, recordedIn);
      await runtime.events.publish(batch, log);
    },
  };
  return { ...deps, runtime: {
    now: () => runtime.now(), ids: runtime.ids, signer: runtime.signer, events,
    ...(runtime.lock ? { lock: runtime.lock.bind(runtime) } : {}),
  }, events: reader };
}

/** A transaction-aware adapter can supply the cursor even to a host upgraded in place.
 * Existing Supabase projects acquire it after applying the additive schema migration. */
export async function resolveActivity(deps: Deps): Promise<ActivityReader | undefined> {
  if (deps.events) {
    if (deps.events.available && !(await deps.events.available())) return undefined;
    return deps.events;
  }
  const log = await deps.store.mutationLog?.() ?? deps.store.defaultEventLog;
  return log && createEventService({ log, clock: deps.runtime });
}
