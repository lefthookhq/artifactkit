/**
 * The `db` provider in the chrome: plain verbs go to the server; `watchDoc` and `watchQuery` become a
 * snapshot stream. A watch is "read now, then re-read when the activity cursor says something under
 * this path changed, or the artifact itself was republished", coalesced so a burst of writes costs one
 * read. Visibility is applied by the server on every read, so a revoked or newly-private document simply drops out of the next snapshot.
 *
 * If the server says the viewer lost access (`forbidden`), the stream ends with `revoked`, which is
 * terminal for that listener as the contract describes.
 */

import type { CapabilityProvider } from '../host.ts';
import type { ActivityWatcher } from './activity.ts';

export function createDbProvider(inner: CapabilityProvider, activity: ActivityWatcher): CapabilityProvider {
  return {
    async call(op, args) {
      const result = await inner.call(op, args);
      // Watches re-read only when the cursor moves, so this page's own write should not wait for the next poll.
      if (op !== 'get' && op !== 'query') void activity.tick();
      return result;
    },

    subscribe(op, args, sink) {
      if (op !== 'watchDoc' && op !== 'watchQuery') throw Object.assign(new Error(`db has no stream "${op}"`), { code: 'capability_removed' });
      const path = String(args.path ?? '');
      const read = () => (op === 'watchDoc' ? inner.call('get', { path }) : inner.call('query', { path, query: args.query }));
      // `me` resolves server-side, so a path containing it cannot be matched against event paths here.
      const hasMe = path.split('/').includes('me');
      const relevant = (eventPath: string | undefined) => {
        if (eventPath === undefined || hasMe) return true;
        return op === 'watchDoc' ? eventPath === path : eventPath.startsWith(`${path}/`);
      };

      let alive = true;
      let inflight = false;
      let again = false;
      const refresh = async (): Promise<void> => {
        if (!alive) return;
        if (inflight) {
          again = true;
          return;
        }
        inflight = true;
        try {
          const value = await read();
          if (alive) sink.data(value);
        } catch (error) {
          if (!alive) return;
          const e = error as { code?: string; message?: string };
          alive = false;
          stop();
          sink.error({ code: e.code === 'forbidden' || e.code === 'unauthorized' || e.code === 'not_found' ? 'revoked' : e.code === 'invalid' ? 'invalid_argument' : (e.code ?? 'unavailable'), message: e.message ?? 'The subscription failed' });
        } finally {
          inflight = false;
          if (again && alive) {
            again = false;
            void refresh();
          }
        }
      };

      const stop = activity.on((record) => {
        const { type, path: eventPath } = record.event;
        // A republish may carry new `db.rules`: a path that became private produces no data event the viewer is
        // allowed to see, so only the version change tells this watch to re-read and report that it vanished.
        if (type === 'artifact.updated' || type === 'artifact.published' || (type === 'artifact.data.changed' && relevant(eventPath))) void refresh();
      }, (error) => {
        if (!alive || !(error.auth || error.status === 404)) return;
        alive = false;
        stop();
        sink.error({ code: 'revoked', message: error.message });
      });
      void refresh();
      return () => {
        alive = false;
        stop();
      };
    },
  };
}
