/**
 * The artifact side of the capability channel: `call` for a request/reply, `subscribe` for a stream.
 *
 * Both guards from the storage bridge apply and for the same reason: a reply is also just a message.
 *   - it must come from `window.parent` (captured at install, not re-read per message);
 *   - it must echo this install's random token, and a request id (or subscription id) we really sent.
 * A silent chrome turns into a rejected promise with code `timeout`, never a page that hangs.
 */

import { CAP_CHANNEL, isCapEvent, isCapReply, type CapError, type CapRequest } from './protocol.ts';

export interface CapBridgeOptions {
  readonly view?: Window & typeof globalThis;
  readonly timeoutMs?: number;
  readonly token?: string;
}

export interface CapSubscription {
  data(value: unknown): void;
  error(error: CapError): void;
  end?(): void;
}

export interface CapBridge {
  /**
   * `options.timeoutMs` overrides the default for ONE call: a download waits on a person's decision and
   * on several range reads, an upload moves megabytes, and neither fits the 10 s that suits a lookup.
   */
  call(cap: string, op: string, args?: Record<string, unknown>, options?: { readonly timeoutMs?: number }): Promise<unknown>;
  /** Opens a stream. The returned function ends it (idempotent) and tells the chrome to stop. */
  subscribe(cap: string, op: string, args: Record<string, unknown>, handlers: CapSubscription): () => void;
  dispose(): void;
}

const randomToken = () => globalThis.crypto?.randomUUID?.() ?? `t${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

export const capError = (code: string, message: string, detail?: Record<string, unknown>): Error & { code: string; detail?: Record<string, unknown> } =>
  Object.assign(new Error(message), { code }, detail ? { detail } : {});

export function installCapabilityBridge(options: CapBridgeOptions = {}): CapBridge {
  const view = options.view ?? (globalThis as unknown as Window & typeof globalThis);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const token = options.token ?? randomToken();
  const parent = view.parent;

  const pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const streams = new Map<string, CapSubscription>();
  let counter = 0;
  let disposed = false;

  const onMessage = (event: MessageEvent) => {
    if (event.source !== parent) return;
    if (isCapReply(event.data)) {
      const reply = event.data;
      if (reply.token !== token) return;
      const entry = pending.get(reply.id);
      if (!entry) return;
      pending.delete(reply.id);
      clearTimeout(entry.timer);
      if (reply.ok) entry.resolve(reply.result ?? null);
      else entry.reject(capError(reply.error?.code ?? 'error', reply.error?.message ?? 'The capability call failed', reply.error?.detail));
      return;
    }
    if (isCapEvent(event.data)) {
      const message = event.data;
      if (message.token !== token) return;
      const stream = streams.get(message.sub);
      if (!stream) return;
      if (message.kind === 'data') stream.data(message.data);
      else if (message.kind === 'error') {
        streams.delete(message.sub);
        stream.error(message.error ?? { code: 'unavailable', message: 'The subscription failed' });
      } else {
        streams.delete(message.sub);
        stream.end?.();
      }
    }
  };

  const listeners = view as unknown as {
    addEventListener(type: 'message', fn: (event: MessageEvent) => void): void;
    removeEventListener(type: 'message', fn: (event: MessageEvent) => void): void;
  };
  listeners.addEventListener('message', onMessage);

  const post = (request: CapRequest) => parent.postMessage(request, '*');

  const call = (cap: string, op: string, args?: Record<string, unknown>, subscribe = false, id = `c${++counter}`, waitMs = timeoutMs): Promise<unknown> =>
    new Promise<unknown>((resolve, reject) => {
      if (disposed) return reject(capError('disposed', 'The bridge was disposed'));
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(capError('timeout', 'The viewer did not answer; this capability is unavailable'));
      }, waitMs);
      pending.set(id, { resolve, reject, timer });
      post({ channel: CAP_CHANNEL, token, id, cap, op, ...(args ? { args } : {}), ...(subscribe ? { subscribe: true } : {}) });
    });

  return {
    call: (cap, op, args, callOptions) => call(cap, op, args, false, `c${++counter}`, callOptions?.timeoutMs ?? timeoutMs),

    subscribe(cap, op, args, handlers) {
      const id = `s${++counter}`;
      streams.set(id, handlers);
      let open = true;
      void call(cap, op, args, true, id).catch((error: { code?: string; message?: string }) => {
        if (!streams.delete(id)) return;
        handlers.error({ code: error.code ?? 'unavailable', message: error.message ?? 'The subscription failed' });
      });
      return () => {
        if (!open) return;
        open = false;
        if (streams.delete(id) && !disposed) void call(cap, 'unsubscribe', { sub: id }).catch(() => {});
      };
    },

    dispose() {
      disposed = true;
      listeners.removeEventListener('message', onMessage);
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(capError('disposed', 'The bridge was disposed'));
      }
      pending.clear();
      streams.clear();
    },
  };
}
