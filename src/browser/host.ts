/**
 * The chrome side of the storage bridge.
 *
 * The chrome is the only party with a session, so it is the only party that may call the API. It
 * accepts a request only from the frame it mounted, answers with the same token and request id, and
 * relays the typed error it got rather than a bare 500.
 *
 *   const host = createStorageHost({ frame: () => iframe.contentWindow, call: apiCall });
 *   window.addEventListener('message', host.onMessage);
 *
 * `call` is supplied by the embedding app, which is what keeps this module free of HTTP and auth:
 * in the kit's own viewer it is a `fetch` with the session cookie; in a test it is a stub.
 */

import {
  CAP_EVENT_CHANNEL,
  CAP_REPLY_CHANNEL,
  STORAGE_REPLY_CHANNEL,
  isCapRequest,
  isStorageRequest,
  type CapError,
  type CapEvent,
  type CapReply,
  type CapRequest,
  type StorageRequest,
  type StorageReply,
} from './protocol.ts';

export interface StorageHostOptions {
  /** The artifact frame. Called per message so a swapped iframe does not go stale. */
  readonly frame: () => { postMessage(message: unknown, targetOrigin: string): void } | null;
  /** Performs the operation. Throw an object with `code`/`message` to relay it to the page. */
  readonly call: (request: StorageRequest) => Promise<unknown>;
}

export interface StorageHost {
  onMessage(event: MessageEvent): void;
}

export function createStorageHost(options: StorageHostOptions): StorageHost {
  return {
    onMessage(event: MessageEvent): void {
      const frame = options.frame();
      // Only the mounted artifact may ask, and only for its own session: `event.source` is the one
      // property a sender cannot forge.
      if (!frame || event.source !== frame) return;
      if (!isStorageRequest(event.data)) return;

      const request = event.data;
      const reply = (partial: Omit<StorageReply, 'channel' | 'token' | 'id'>) => {
        const message: StorageReply = {
          channel: STORAGE_REPLY_CHANNEL,
          token: request.token,
          id: request.id,
          ...partial,
        };
        frame.postMessage(message, '*');
      };

      void options.call(request).then(
        (result) => reply({ ok: true, result: result ?? null }),
        (error: unknown) => {
          const shaped = error as { code?: string; message?: string };
          reply({
            ok: false,
            error: {
              code: typeof shaped?.code === 'string' ? shaped.code : 'error',
              message: typeof shaped?.message === 'string' ? shaped.message : 'The storage call failed',
            },
          });
        },
      );
    },
  };
}

/* ── The capability host (ADR 0007) ───────────────────────────────────────
 *
 * Takes ONE provider per capability and speaks the single `artifactkit.cap` channel. Where
 * `createStorageHost` has one `call` for everything, this routes by capability name, so each
 * capability's provider lives in its own module (HTTP-backed, chrome-only, or a test double) and
 * adding one means registering it here, nothing more.
 *
 * It still answers the old `artifactkit.storage` channel, by routing it to the `storage` provider, so
 * a page published against the earlier bridge is unaffected.
 */

export interface SubscriptionSink {
  data(value: unknown): void;
  error(error: CapError): void;
  end(): void;
}

export interface CapabilityProvider {
  call(op: string, args: Record<string, unknown>): Promise<unknown>;
  /** Present when the capability streams (db snapshots, custom anchors). Returns the unsubscribe. */
  subscribe?(op: string, args: Record<string, unknown>, sink: SubscriptionSink): (() => void) | Promise<() => void>;
}

export interface CapabilityHostOptions {
  readonly frame: () => { postMessage(message: unknown, targetOrigin: string): void } | null;
  readonly providers: Readonly<Record<string, CapabilityProvider>>;
  /**
   * Which capabilities this view can run, answered to `runtime.manifest`. The chrome fills it from the
   * server (`GET …/cap`), so a name the viewer's level cannot run is simply absent, and `claude.use`
   * resolves null for it.
   */
  readonly manifest: () => Promise<readonly { name: string; config?: Record<string, unknown> }[]> | readonly { name: string; config?: Record<string, unknown> }[];
  /** At most this many open subscriptions per view (Claude's db contract is 64). */
  readonly maxSubscriptions?: number;
}

export interface CapabilityHost {
  onMessage(event: MessageEvent): void;
  /** Close every open subscription; call when the frame goes away. */
  dispose(): void;
}

const shapeError = (error: unknown): CapError => {
  const e = error as { code?: unknown; message?: unknown; detail?: unknown } | null;
  return {
    code: typeof e?.code === 'string' ? e.code : 'error',
    message: typeof e?.message === 'string' ? e.message : 'The capability call failed',
    ...(e?.detail && typeof e.detail === 'object' ? { detail: e.detail as Record<string, unknown> } : {}),
  };
};

export function createCapabilityHost(options: CapabilityHostOptions): CapabilityHost {
  const max = options.maxSubscriptions ?? 64;
  const subs = new Map<string, () => void>(); // `${token}:${sub id}` -> unsubscribe
  let disposed = false;

  const storage = (event: MessageEvent, frame: { postMessage(m: unknown, o: string): void }) => {
    const request = event.data as StorageRequest;
    const provider = options.providers.storage;
    const reply = (partial: Omit<StorageReply, 'channel' | 'token' | 'id'>) =>
      frame.postMessage({ channel: STORAGE_REPLY_CHANNEL, token: request.token, id: request.id, ...partial } satisfies StorageReply, '*');
    if (!provider) return reply({ ok: false, error: { code: 'unavailable', message: 'Artifact state is not available here' } });
    const { channel: _c, token: _t, id: _i, op, ...args } = request;
    void provider.call(op, args as Record<string, unknown>).then(
      (result) => reply({ ok: true, result: result ?? null }),
      (error: unknown) => reply({ ok: false, error: shapeError(error) }),
    );
  };

  return {
    onMessage(event) {
      const frame = options.frame();
      if (disposed || !frame || event.source !== frame) return;
      if (isStorageRequest(event.data)) return storage(event, frame);
      if (!isCapRequest(event.data)) return;

      const request: CapRequest = event.data;
      const reply = (partial: Omit<CapReply, 'channel' | 'token' | 'id'>) =>
        frame.postMessage({ channel: CAP_REPLY_CHANNEL, token: request.token, id: request.id, ...partial } satisfies CapReply, '*');
      const fail = (error: unknown) => reply({ ok: false, error: shapeError(error) });
      const args = request.args ?? {};

      if (request.cap === 'runtime') {
        if (request.op !== 'manifest') return fail({ code: 'invalid', message: 'runtime only answers manifest' });
        void Promise.resolve(options.manifest()).then((list) => reply({ ok: true, result: list }), fail);
        return;
      }

      const provider = options.providers[request.cap];
      if (!provider) return fail({ code: 'not_granted', message: 'Capability not available' });

      if (request.op === 'unsubscribe') {
        const key = `${request.token}:${String(args.sub)}`;
        subs.get(key)?.();
        subs.delete(key);
        return reply({ ok: true, result: null });
      }

      if (request.subscribe) {
        if (!provider.subscribe) return fail({ code: 'capability_removed', message: `${request.cap}.${request.op} does not stream` });
        if (subs.size >= max) return fail({ code: 'resource_exhausted', message: `At most ${max} subscriptions per view` });
        const key = `${request.token}:${request.id}`;
        const send = (partial: Omit<CapEvent, 'channel' | 'token' | 'sub'>) =>
          frame.postMessage({ channel: CAP_EVENT_CHANNEL, token: request.token, sub: request.id, ...partial } satisfies CapEvent, '*');
        // The reservation goes in before the provider runs, so two racing subscribes cannot both pass the cap.
        subs.set(key, () => {});
        void Promise.resolve(
          provider.subscribe(request.op, args, {
            data: (value) => subs.has(key) && send({ kind: 'data', data: value }),
            error: (error) => {
              if (subs.delete(key)) send({ kind: 'error', error });
            },
            end: () => {
              if (subs.delete(key)) send({ kind: 'end' });
            },
          }),
        ).then(
          (unsubscribe) => {
            if (subs.has(key)) subs.set(key, unsubscribe);
            else unsubscribe();
            reply({ ok: true, result: null });
          },
          (error: unknown) => {
            subs.delete(key);
            fail(error);
          },
        );
        return;
      }

      void provider.call(request.op, args).then((result) => reply({ ok: true, result: result ?? null }), fail);
    },

    dispose() {
      disposed = true;
      for (const unsubscribe of subs.values()) unsubscribe();
      subs.clear();
    },
  };
}
