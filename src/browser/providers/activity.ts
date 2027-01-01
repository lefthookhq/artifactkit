/**
 * Activity watcher: the chrome's one poll of the artifact's event cursor (ADR 0003), fanned out to
 * whoever cares. `db` snapshots re-read when `artifact.data.changed` names a path they show, and a
 * page that republished itself reloads every open view when a newer version appears. No websocket:
 * the cursor is the contract, so SSE can replace the poll without touching a subscriber.
 *
 * Events carry paths and versions, never values, so a viewer who cannot read a document learns only
 * that something changed somewhere; the re-read is what applies their access.
 *
 * A hidden page does not poll: every tick is several store reads, and nobody is looking. It catches up
 * from its cursor the moment it is visible again, so nothing is missed, only delayed.
 */

import { documentVisibility, type Visibility } from '../visibility.ts';

export interface ActivityRecord {
  readonly seq: number;
  readonly event: { readonly type: string; readonly path?: string; readonly version?: number; readonly deleted?: boolean };
}

/** Why a poll failed. `auth` means the server refused the credential (401/403): the viewer lost access or signed out. */
export interface ActivityError {
  readonly code: string;
  readonly message: string;
  readonly status?: number;
  readonly auth: boolean;
}

/** Thrown by a `fetchEvents` that got an answer, just not the one it needed. */
export class ActivityPollError extends Error implements ActivityError {
  readonly code: string;
  readonly status: number;
  readonly auth: boolean;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.auth = status === 401 || status === 403;
  }
}

export type ActivityState = { readonly status: 'ok' } | { readonly status: 'error'; readonly error: ActivityError };

export interface ActivityWatcherOptions {
  /** The embedding app's read of `GET …/events?after=<seq>`. */
  readonly fetchEvents: (after: number) => Promise<{ events: readonly ActivityRecord[]; cursor: number }>;
  /** Start here. The history before a page load is not news; seed with the latest seq you know. */
  readonly after?: number;
  /** Time between polls while the page is visible. Default 2000 ms. */
  readonly intervalMs?: number;
  /** Where "the page is hidden" comes from. Default `document`; without one the watcher never pauses. */
  readonly visibility?: Visibility;
  /** A version newer than `loadedVersion` was published: reload to the winner. */
  readonly loadedVersion?: number;
  readonly onNewVersion?: (version: number) => void;
  /** A poll failed. Called once per failing streak (and again if the reason changes), not every tick. */
  readonly onError?: (error: ActivityError) => void;
  /** The first poll that worked after a failing streak. */
  readonly onRecovered?: () => void;
}

export interface ActivityWatcher {
  /** Listen to every record. Returns the stop function. */
  on(listener: (record: ActivityRecord) => void, onError?: (error: ActivityError) => void): () => void;
  /** Whether the last poll worked. An empty answer and a refused one are different things. */
  state(): ActivityState;
  /** One poll; the interval just calls this. Exposed so tests and SSE bridges can drive it. */
  tick(): Promise<void>;
  start(): void;
  stop(): void;
}

export function createActivityWatcher(options: ActivityWatcherOptions): ActivityWatcher {
  const listeners = new Set<(record: ActivityRecord) => void>();
  const errorListeners = new Set<(error: ActivityError) => void>();
  let cursor = options.after ?? 0;
  const visibility = options.visibility ?? documentVisibility();
  let timer: ReturnType<typeof setInterval> | undefined;
  let offVisibility: (() => void) | undefined;
  let busy = false;
  let announced = options.loadedVersion ?? 0;
  let failing: ActivityError | null = null;

  const failed = (error: unknown) => {
    const e = error as Partial<ActivityError> | null;
    const next: ActivityError = {
      code: typeof e?.code === 'string' ? e.code : 'unavailable',
      message: error instanceof Error ? error.message : 'The activity poll failed',
      ...(typeof e?.status === 'number' ? { status: e.status } : {}),
      auth: e?.auth === true,
    };
    const changed = !failing || failing.code !== next.code || failing.status !== next.status;
    failing = next;
    for (const listener of errorListeners) listener(next);
    if (changed) options.onError?.(next);
  };

  const poll = () => { timer ??= setInterval(() => void tick(), options.intervalMs ?? 2000); };
  const pause = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };

  const tick = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      // Drain: a burst can be longer than one page, and stopping at the first page would leave a
      // snapshot stale until the next unrelated write.
      for (let page = 0; page < 20; page++) {
        const { events, cursor: next } = await options.fetchEvents(cursor);
        if (failing) {
          failing = null;
          options.onRecovered?.();
        }
        // The server may hold events back (a viewer is shown only some of them) yet still move the
        // cursor; stopping at an empty page would re-read the same held-back page forever.
        const moved = next > cursor;
        cursor = Math.max(cursor, next);
        if (events.length === 0 && !moved) break;
        for (const record of events) {
          for (const listener of listeners) listener(record);
          const v = record.event.version;
          if ((record.event.type === 'artifact.updated' || record.event.type === 'artifact.published') && typeof v === 'number' && v > announced) {
            announced = v;
            options.onNewVersion?.(v);
          }
        }
      }
    } catch (error) {
      // Retried on the next tick and the page keeps its last snapshot, but say so: a refused poll must
      // not look like a quiet artifact.
      failed(error);
    } finally {
      busy = false;
    }
  };

  return {
    on(listener, onError) {
      listeners.add(listener);
      if (onError) errorListeners.add(onError);
      return () => {
        listeners.delete(listener);
        if (onError) errorListeners.delete(onError);
      };
    },
    state: () => (failing ? { status: 'error', error: failing } : { status: 'ok' }),
    tick,
    start() {
      if (offVisibility) return;
      offVisibility = visibility.onChange(() => {
        if (visibility.hidden()) return pause();
        poll();
        void tick();
      });
      if (!visibility.hidden()) poll();
    },
    stop() {
      offVisibility?.();
      offVisibility = undefined;
      pause();
    },
  };
}
