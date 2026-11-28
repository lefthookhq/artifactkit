/**
 * Node runtime services: clock, ids, HMAC signing, an in-process lock, and a no-op event sink.
 * Nothing here is domain-specific — swap any of it without touching the use cases.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ARTIFACT_ID_PATTERN, type ArtifactId } from '../../domain/artifact/artifact.ts';
import { THREAD_ID_PATTERN, type ThreadId } from '../../domain/comment/thread.ts';
import type { Clock, EventSink, IdSource, Lock, Runtime, TokenSigner } from '../../ports/index.ts';

const BASE36 = '0123456789abcdefghijklmnopqrstuvwxyz';

function base36(bytes: number): string {
  const buf = randomBytes(bytes);
  let out = '';
  for (const byte of buf) out += BASE36[byte % 36];
  return out;
}

export const randomIds: IdSource = {
  artifactId: () => `art_${base36(16)}` as ArtifactId,
  threadId: () => `thr_${base36(16)}` as ThreadId,
  shareToken: () => base36(43),
};

export const systemClock: Clock = { now: () => new Date() };

export function droppingEvents(): EventSink {
  return { publish: async () => {} };
}

export function collectingEvents(): EventSink & { readonly seen: { type: string }[] } {
  const seen: { type: string }[] = [];
  return { seen, publish: async (events) => void seen.push(...events) };
}

/**
 * HS256-style signature over the payload, hex encoded. The reference implementation is this; a
 * deployment with a KMS replaces the TokenSigner port and nothing else.
 */
export function hmacSigner(secret: string): TokenSigner {
  if (secret.length < 16) throw new Error('A view-token secret needs at least 16 characters');
  const mac = (payload: string) => createHmac('sha256', secret).update(payload).digest('hex');
  return {
    sign: async (payload) => `${payload}.${mac(payload)}`,
    verify: async (payload, token) => {
      const expected = Buffer.from(mac(payload));
      const actual = Buffer.from(token);
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    },
  };
}

/** Serialises work per key. Used when the store has no compare-and-set of its own. */
export function inProcessLock(): Lock {
  const chains = new Map<string, Promise<unknown>>();
  return async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const previous = chains.get(key) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    chains.set(
      key,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  };
}

export interface RuntimeOptions {
  readonly secret: string;
  readonly events?: EventSink;
  readonly clock?: Clock;
  readonly ids?: IdSource;
  readonly lock?: boolean;
}

export function nodeRuntime(options: RuntimeOptions): Runtime {
  const clock = options.clock ?? systemClock;
  return {
    now: () => clock.now(),
    ids: options.ids ?? randomIds,
    signer: hmacSigner(options.secret),
    events: options.events ?? droppingEvents(),
    ...(options.lock === false ? {} : { lock: inProcessLock() }),
  };
}

/** Guards for adapter authors: ids that leave this process must satisfy the domain patterns. */
export function assertIdShapes(): void {
  const id = randomIds.artifactId();
  const thread = randomIds.threadId();
  if (!ARTIFACT_ID_PATTERN.test(id)) throw new Error(`Generated artifact id is invalid: ${id}`);
  if (!THREAD_ID_PATTERN.test(thread)) throw new Error(`Generated thread id is invalid: ${thread}`);
}
