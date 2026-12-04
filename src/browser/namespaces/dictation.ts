/**
 * `claude.use("dictation")` in the page (ADR 0007 §7): the viewer speaks, the page receives text.
 *
 * The microphone belongs to the chrome; the page never sees audio. Because the first `start()` may
 * wait on a consent dialog far longer than the channel's ten-second reply budget, `start` and `stop`
 * are acknowledged at once and their OUTCOME arrives as an event on the one `events` stream, which is
 * what this namespace awaits. The state machine here mirrors the chrome's from `state` events, so
 * `active()` is synchronous and `onState` replays a non-idle state to a late subscriber.
 *
 * `start()` must run from the viewer's own click or key press: where the browser exposes
 * `navigator.userActivation` the page checks it synchronously and rejects `no_gesture` otherwise. The
 * chrome cannot prove a gesture that happened inside the frame, so this is a best-effort courtesy, and
 * the consent dialog (shown by the chrome) is the real gate.
 */

type State = 'idle' | 'starting' | 'listening' | 'finishing';
type EndReason = 'stopped' | 'viewer_stopped' | 'hidden' | 'time_limit' | 'not_granted' | 'dismissed' | 'unavailable' | 'rate_limited' | 'upstream_error';
type ErrorCode = 'invalid_argument' | 'no_gesture' | 'not_granted' | 'dismissed' | 'stopped' | 'unavailable' | 'rate_limited' | 'upstream_error';
interface DictationError { code: ErrorCode; message: string }

import type { CapBridge } from '../cap-bridge.ts';

const CODES = new Set<string>(['invalid_argument', 'no_gesture', 'not_granted', 'dismissed', 'stopped', 'unavailable', 'rate_limited', 'upstream_error']);
const REASONS = new Set<string>(['stopped', 'viewer_stopped', 'hidden', 'time_limit', 'not_granted', 'dismissed', 'unavailable', 'rate_limited', 'upstream_error']);
const BCP47 = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

const fail = (code: ErrorCode, message: string): DictationError => ({ code, message });
const codeOf = (c: unknown): ErrorCode => (typeof c === 'string' && CODES.has(c) ? (c as ErrorCode) : 'upstream_error');

export function createDictationNamespace(bridge: CapBridge) {
  let state: State = 'idle';
  const partial = new Set<(e: { text: string }) => void>();
  const final = new Set<(e: { text: string }) => void>();
  const states = new Set<(e: { state: State; reason?: EndReason }) => void>();
  let starting: { resolve(): void; reject(e: DictationError): void } | undefined;
  const idleWaiters = new Set<() => void>();

  const each = <T>(set: Set<(e: T) => void>, e: T) => {
    for (const h of [...set]) try { h(e); } catch (error) { try { globalThis.reportError?.(error); } catch { /* nothing */ } }
  };

  bridge.subscribe('dictation', 'events', {}, {
    data: (value) => {
      const e = value as { type?: string; text?: string; state?: State; reason?: string; code?: string; message?: string };
      if (e.type === 'partial' && typeof e.text === 'string') each(partial, { text: e.text });
      else if (e.type === 'final' && typeof e.text === 'string') each(final, { text: e.text });
      else if (e.type === 'started') {
        starting?.resolve();
        starting = undefined;
      } else if (e.type === 'start_failed') {
        starting?.reject(fail(codeOf(e.code), e.message ?? 'Dictation did not start'));
        starting = undefined;
      } else if (e.type === 'state' && typeof e.state === 'string') {
        state = e.state;
        const reason = e.state === 'idle' ? (e.reason && REASONS.has(e.reason) ? (e.reason as EndReason) : 'upstream_error') : undefined;
        each(states, { state, ...(reason ? { reason } : {}) });
        if (state === 'idle') {
          for (const w of [...idleWaiters]) w();
          idleWaiters.clear();
          if (starting) {
            // Ended before it was listening: the contract's "stopped" rejection (or the failure's own code).
            starting.reject(fail(reason === 'not_granted' || reason === 'dismissed' || reason === 'unavailable' || reason === 'rate_limited' || reason === 'upstream_error' ? reason : 'stopped', 'Dictation ended before it was listening'));
            starting = undefined;
          }
        }
      }
    },
    error: () => {
      // The chrome went away: nothing is listening any more.
      state = 'idle';
      each(states, { state: 'idle', reason: 'unavailable' });
      starting?.reject(fail('unavailable', 'Dictation is not available'));
      starting = undefined;
      for (const w of [...idleWaiters]) w();
      idleWaiters.clear();
    },
  });

  const whenIdle = () => (state === 'idle' ? Promise.resolve() : new Promise<void>((resolve) => idleWaiters.add(resolve)));

  const start = async (options?: { language?: string }): Promise<void> => {
    if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) throw fail('invalid_argument', 'start(options): options is an object');
    if (options?.language !== undefined && (typeof options.language !== 'string' || !BCP47.test(options.language))) throw fail('invalid_argument', 'language is a BCP 47 tag such as "en-US"');
    const activation = (globalThis.navigator as { userActivation?: { isActive: boolean } } | undefined)?.userActivation;
    if (activation && activation.isActive === false) throw fail('no_gesture', 'start() must be called from the viewer\'s own click or key press, before anything is awaited');
    if (state === 'listening') return;
    if (state === 'finishing') await whenIdle();
    if (state === 'starting' && starting) return new Promise<void>((resolve, reject) => { const prior = starting as { resolve(): void; reject(e: DictationError): void }; starting = { resolve: () => { prior.resolve(); resolve(); }, reject: (e) => { prior.reject(e); reject(e); } }; });
    const outcome = new Promise<void>((resolve, reject) => { starting = { resolve, reject }; });
    try {
      await bridge.call('dictation', 'start', options?.language ? { language: options.language } : {});
    } catch (error) {
      starting = undefined;
      const e = error as { code?: string; message?: string };
      throw fail(e.code === 'forbidden' ? 'unavailable' : codeOf(e.code), e.message ?? 'Dictation did not start');
    }
    return outcome;
  };

  const stop = async (): Promise<void> => {
    if (state === 'idle') return;
    const idle = whenIdle();
    try {
      await bridge.call('dictation', 'stop', {});
    } catch (error) {
      const e = error as { code?: string; message?: string };
      throw fail(codeOf(e.code), e.message ?? 'Dictation did not stop');
    }
    await idle;
  };

  const on = <T>(set: Set<(e: T) => void>) => (handler: (e: T) => void) => {
    if (typeof handler !== 'function') throw new TypeError('handler must be a function');
    set.add(handler);
    return () => void set.delete(handler);
  };

  return Object.freeze({
    start,
    stop,
    active: (): boolean => state !== 'idle',
    onPartial: on(partial),
    onFinal: on(final),
    onState: (handler: (e: { state: State; reason?: EndReason }) => void) => {
      if (typeof handler !== 'function') throw new TypeError('handler must be a function');
      states.add(handler);
      // Not idle at registration: the handler hears the current state once, just after this returns.
      if (state !== 'idle') queueMicrotask(() => { if (states.has(handler)) try { handler({ state }); } catch { /* the handler's own error */ } });
      return () => void states.delete(handler);
    },
  });
}

/** Does the chrome offer dictation to this view? The chrome answers `false` where it has no recognizer. */
export async function dictationOffered(bridge: CapBridge): Promise<boolean> {
  try {
    return (await bridge.call('dictation', 'available', {})) === true;
  } catch {
    return false;
  }
}
