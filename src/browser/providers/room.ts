/**
 * `room` in the chrome: owns the hub connection for one open document.
 *
 * The page cannot hold a socket or a long poll (it has no network), so the chrome does: it mints this
 * document's peer label, connects, long-polls for what is new and pushes it to the page as events.
 * It is also the half that makes reconnecting free for the page: when the hub forgets the peer (idle
 * reaping, a restart), it connects again under the SAME label, re-joins the named rooms, and tells the
 * page `connected` flipped; the page re-asserts its presence on that edge and re-sends nothing else.
 *
 * Two things the page is never allowed to supply: the peer label (a call carries only what the page
 * means: topic, data, fields; the label is added here) and which principal it is (the server decides
 * from the session). A label that someone else holds is refused by the hub, and a new one is minted.
 *
 * Failure mapping: `forbidden` before ever connecting is `not_granted`; after having been connected it
 * is `revoked` (access was withdrawn while running). Both are terminal for the page load.
 */

import type { CapabilityProvider, SubscriptionSink } from '../host.ts';
import { readFailure, relayed } from './cap-failure.ts';

export interface RoomProviderOptions {
  /** Mint a peer label: 8-32 of a-z 0-9. Default: random. Injected for tests. */
  readonly newPeer?: () => string;
  /** How long one poll may be held by the server. Default 20 s. */
  readonly pollWaitMs?: number;
  /** Wait between retries after a transient failure. Default backs off 1 s to 10 s. */
  readonly backoffMs?: (attempt: number) => number;
}

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const randomPeer = (): string => {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
};

export function createRoomProvider(inner: CapabilityProvider, options: RoomProviderOptions = {}): CapabilityProvider {
  const newPeer = options.newPeer ?? randomPeer;
  const pollWaitMs = options.pollWaitMs ?? 20_000;
  const backoff = options.backoffMs ?? ((n) => Math.min(10_000, 1000 * 2 ** Math.min(n, 4)));
  let peer = newPeer();
  const joined = new Set<string>();
  let ready: Promise<void> | null = null;
  let everConnected = false;
  // Bumped whenever the hub's record of this peer is gone (it forgot us, or we took a new label): the
  // hub numbers deliveries per peer, so only then is a stored cursor meaningless. A transient failure
  // leaves it alone, and the next poll re-acknowledges what was already delivered instead of replaying it.
  let epoch = 0;

  const ensure = (): Promise<void> =>
    (ready ??= (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await inner.call('connect', { peer });
          break;
        } catch (error) {
          // A label someone else holds: mint another once, then give up.
          if (readFailure(error).transport === 'conflict' && attempt === 0) { peer = newPeer(); epoch++; continue; }
          throw error;
        }
      }
      for (const room of joined) await inner.call('join', { peer, room }).catch(() => undefined);
      everConnected = true;
    })().catch((error) => {
      ready = null;
      throw error;
    }));

  const lost = () => { ready = null; };
  const forgotten = () => { epoch++; lost(); };

  /** What the page sees for a failed call. */
  const page = (error: unknown): Error => {
    const f = readFailure(error);
    if (f.transport === 'not_found') forgotten();
    const code =
      f.code === 'forbidden' ? (everConnected ? 'revoked' : 'not_granted')
      : f.code === 'invalid' ? 'invalid_argument'
      : f.code === 'resource_exhausted' ? 'rate_limited'
      : f.code === 'not_found' ? 'upstream_error'
      : f.code;
    return relayed({ code, message: f.message });
  };

  return {
    async call(op, args) {
      const room = typeof args.room === 'string' ? args.room : '';
      if (op !== 'join' && op !== 'leave' && op !== 'emit' && op !== 'presence') throw relayed({ code: 'capability_removed', message: `room has no operation "${op}"` });
      try {
        switch (op) {
          case 'join':
            await ensure();
            await inner.call('join', { peer, room });
            joined.add(room);
            return null;
          case 'leave':
            joined.delete(room);
            await inner.call('leave', { peer, room });
            return null;
          case 'emit':
            await ensure();
            return await inner.call('emit', { peer, room, topic: args.topic, ...(args.data === undefined ? {} : { data: args.data }) });
          default:
            await ensure();
            return await inner.call('presence', { peer, room, fields: args.fields });
        }
      } catch (error) {
        throw page(error);
      }
    },

    subscribe(op, _args, sink: SubscriptionSink) {
      if (op !== 'stream') throw relayed({ code: 'capability_removed', message: `room has no stream "${op}"` });
      let alive = true;
      let cursor = 0;
      let seen = epoch;
      let attempt = 0;
      let wasConnected = false;

      const flip = (connected: boolean) => {
        if (wasConnected === connected) return;
        wasConnected = connected;
        sink.data({ type: 'connection', connected, peer });
      };

      void (async () => {
        while (alive) {
          try {
            if (!ready) {
              await ensure();
              attempt = 0;
            }
            if (seen !== epoch) { seen = epoch; cursor = 0; }
            flip(true);
            const poll = (await inner.call('poll', { peer, after: cursor, waitMs: pollWaitMs })) as { cursor: number; items: unknown[] };
            if (!alive) return;
            cursor = poll.cursor;
            for (const item of poll.items) sink.data({ type: 'item', item });
          } catch (error) {
            if (!alive) return;
            const f = readFailure(error);
            if (f.transport === 'not_found') {
              // The hub forgot this peer: connect again under the same label.
              forgotten();
              flip(false);
              continue;
            }
            if (f.code === 'forbidden' || f.transport === 'forbidden') {
              alive = false;
              sink.error({ code: everConnected ? 'revoked' : 'not_granted', message: f.message });
              return;
            }
            // Transient: say so, wait, try again. The page keeps its last roster and drops sends meanwhile.
            // The connection is kept: a hub that really lost the peer answers the retry with not_found, and
            // reconnecting blindly here could silently re-create a reaped peer under a stale cursor.
            flip(false);
            await new Promise((resolve) => setTimeout(resolve, backoff(attempt++)));
          }
        }
      })();

      return () => {
        if (!alive) return;
        alive = false;
        void inner.call('disconnect', { peer }).catch(() => undefined);
        ready = null;
        joined.clear();
      };
    },
  };
}
