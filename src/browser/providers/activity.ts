/**
 * Activity watcher: the chrome's one poll of the artifact's event cursor (ADR 0003), fanned out to
 * whoever cares. `db` snapshots re-read when `artifact.data.changed` names a path they show, and a
 * page that republished itself reloads every open view when a newer version appears. No websocket:
 * the cursor is the contract, so SSE can replace the poll without touching a subscriber.
 *
 * Events carry paths and versions, never values, so a viewer who cannot read a document learns only
 * that something changed somewhere; the re-read is what applies their access.
 */

export interface ActivityRecord {
  readonly seq: number;
  readonly event: { readonly type: string; readonly path?: string; readonly version?: number; readonly deleted?: boolean };
}

export interface ActivityWatcherOptions {
  /** The embedding app's read of `GET …/events?after=<seq>`. */
  readonly fetchEvents: (after: number) => Promise<{ events: readonly ActivityRecord[]; cursor: number }>;
  /** Start here. The history before a page load is not news; seed with the latest seq you know. */
  readonly after?: number;
  readonly intervalMs?: number;
  /** A version newer than `loadedVersion` was published: reload to the winner. */
  readonly loadedVersion?: number;
  readonly onNewVersion?: (version: number) => void;
}

export interface ActivityWatcher {
  /** Listen to every record. Returns the stop function. */
  on(listener: (record: ActivityRecord) => void): () => void;
  /** One poll; the interval just calls this. Exposed so tests and SSE bridges can drive it. */
  tick(): Promise<void>;
  start(): void;
  stop(): void;
}

export function createActivityWatcher(options: ActivityWatcherOptions): ActivityWatcher {
  const listeners = new Set<(record: ActivityRecord) => void>();
  let cursor = options.after ?? 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let busy = false;
  let announced = options.loadedVersion ?? 0;

  const tick = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      // Drain: a burst can be longer than one page, and stopping at the first page would leave a
      // snapshot stale until the next unrelated write.
      for (let page = 0; page < 20; page++) {
        const { events, cursor: next } = await options.fetchEvents(cursor);
        if (events.length === 0) break;
        cursor = Math.max(cursor, next);
        for (const record of events) {
          for (const listener of listeners) listener(record);
          const v = record.event.version;
          if ((record.event.type === 'artifact.updated' || record.event.type === 'artifact.published') && typeof v === 'number' && v > announced) {
            announced = v;
            options.onNewVersion?.(v);
          }
        }
      }
    } catch {
      // A failed poll is retried on the next tick; the page keeps its last snapshot.
    } finally {
      busy = false;
    }
  };

  return {
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    tick,
    start() {
      if (!timer) timer = setInterval(() => void tick(), options.intervalMs ?? 2000);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
