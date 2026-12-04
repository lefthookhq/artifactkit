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
import { PAGE_OPS, inspectArgs, type PageOps } from './page-ops.ts';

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
 *
 * The page is untrusted and can post any message, so the host decides what is reachable, not the
 * providers behind it. A request is dispatched only when ALL of these hold: the capability is in the
 * manifest this viewer was given (the server's word on who may use what), it is a provider this host
 * holds (an own property, never something inherited from `Object.prototype`), the operation is one the
 * page's namespace defines for that capability (`PAGE_OPS`, with `ops` to extend it for a custom one),
 * and the arguments are a bounded tree of plain data. Anything else is a typed refusal that reaches no
 * provider and no server.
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
   * Which capabilities this view can run, answered to `runtime.manifest` AND enforced on every request:
   * a capability absent here is refused even when a provider is registered for it. The chrome fills it
   * from the server (`GET …/cap`), so a name the viewer's level cannot run is simply absent, and
   * `claude.use` resolves null for it.
   */
  readonly manifest: () => Promise<readonly { name: string; config?: Record<string, unknown> }[]> | readonly { name: string; config?: Record<string, unknown> }[];
  /**
   * The operations a page may send, per capability; merged over the built-in `PAGE_OPS`. Needed only for
   * a capability this package does not define. A capability with no entry accepts no operation.
   */
  readonly ops?: Readonly<Record<string, PageOps>>;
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

const refusal = (code: string, message: string) => ({ code, message });

export function createCapabilityHost(options: CapabilityHostOptions): CapabilityHost {
  const max = options.maxSubscriptions ?? 64;
  const ops: Readonly<Record<string, PageOps>> = { ...PAGE_OPS, ...(options.ops ?? {}) };
  const subs = new Map<string, () => void>(); // JSON [cap, token, sub id] -> unsubscribe
  let disposed = false;

  const providerFor = (cap: string): CapabilityProvider | undefined => (Object.hasOwn(options.providers, cap) ? options.providers[cap] : undefined);
  const opsFor = (cap: string): PageOps | undefined => (Object.hasOwn(ops, cap) ? ops[cap] : undefined);
  const subKey = (cap: string, token: string, sub: string) => JSON.stringify([cap, token, sub]);

  const storage = (event: MessageEvent, frame: { postMessage(m: unknown, o: string): void }, granted: ReadonlySet<string>) => {
    const request = event.data as StorageRequest;
    const reply = (partial: Omit<StorageReply, 'channel' | 'token' | 'id'>) =>
      frame.postMessage({ channel: STORAGE_REPLY_CHANNEL, token: request.token, id: request.id, ...partial } satisfies StorageReply, '*');
    const provider = providerFor('storage');
    if (!provider || !granted.has('storage')) return reply({ ok: false, error: { code: 'unavailable', message: 'Artifact state is not available here' } });
    const { channel: _c, token: _t, id: _i, op, ...args } = request;
    const bad = inspectArgs(args);
    if (bad) return reply({ ok: false, error: bad });
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(provider.call(op, args as Record<string, unknown>));
    } catch (error) {
      return reply({ ok: false, error: shapeError(error) });
    }
    void pending.then(
      (result) => reply({ ok: true, result: result ?? null }),
      (error: unknown) => reply({ ok: false, error: shapeError(error) }),
    );
  };

  const dispatch = (request: CapRequest, frame: { postMessage(m: unknown, o: string): void }, granted: ReadonlySet<string>, list: readonly { name: string; config?: Record<string, unknown> }[]) => {
    const reply = (partial: Omit<CapReply, 'channel' | 'token' | 'id'>) =>
      frame.postMessage({ channel: CAP_REPLY_CHANNEL, token: request.token, id: request.id, ...partial } satisfies CapReply, '*');
    const fail = (error: unknown) => reply({ ok: false, error: shapeError(error) });
    const bad = inspectArgs(request.args);
    if (bad) return fail(bad);
    const args = request.args ?? {};

    if (request.cap === 'runtime') {
      if (request.op !== 'manifest') return fail({ code: 'invalid', message: 'runtime only answers manifest' });
      return reply({ ok: true, result: list });
    }

    // One answer for "not in the manifest", "no provider" and "unknown name": nothing here says which.
    const provider = granted.has(request.cap) ? providerFor(request.cap) : undefined;
    if (!provider) return fail(refusal('not_granted', 'Capability not available'));
    const page = opsFor(request.cap);

    if (request.op === 'unsubscribe') {
      if (typeof args.sub !== 'string') return fail(refusal('invalid', 'unsubscribe needs the id of the subscription'));
      const key = subKey(request.cap, request.token, args.sub);
      subs.get(key)?.();
      subs.delete(key);
      return reply({ ok: true, result: null });
    }

    if (request.subscribe) {
      if (!page?.subscribe?.includes(request.op) || !provider.subscribe) return fail(refusal('capability_removed', `${request.cap} has no stream "${request.op}"`));
      const key = subKey(request.cap, request.token, request.id);
      // A second stream under a live id would replace the first one's stop function and leave it running forever.
      if (subs.has(key)) return fail(refusal('invalid', 'That subscription id is already in use'));
      if (subs.size >= max) return fail(refusal('resource_exhausted', `At most ${max} subscriptions per view`));
      const send = (partial: Omit<CapEvent, 'channel' | 'token' | 'sub'>) =>
        frame.postMessage({ channel: CAP_EVENT_CHANNEL, token: request.token, sub: request.id, ...partial } satisfies CapEvent, '*');
      // The reservation goes in before the provider runs, so two racing subscribes cannot both pass the cap.
      subs.set(key, () => {});
      let started: ReturnType<NonNullable<CapabilityProvider['subscribe']>>;
      try {
        started = provider.subscribe(request.op, args, {
          data: (value) => subs.has(key) && send({ kind: 'data', data: value }),
          error: (error) => {
            if (subs.delete(key)) send({ kind: 'error', error });
          },
          end: () => {
            if (subs.delete(key)) send({ kind: 'end' });
          },
        });
      } catch (error) {
        // A provider that refuses synchronously must still answer and give the slot back.
        subs.delete(key);
        return fail(error);
      }
      void Promise.resolve(started).then(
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

    if (!page?.call.includes(request.op)) return fail(refusal('capability_removed', `${request.cap} has no operation "${request.op}"`));
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(provider.call(request.op, args));
    } catch (error) {
      return fail(error);
    }
    void pending.then((result) => reply({ ok: true, result: result ?? null }), fail);
  };

  return {
    onMessage(event) {
      const frame = options.frame();
      if (disposed || !frame || event.source !== frame) return;
      const legacy = isStorageRequest(event.data);
      if (!legacy && !isCapRequest(event.data)) return;

      const run = (list: readonly { name: string; config?: Record<string, unknown> }[]) => {
        if (disposed) return;
        const granted = new Set(list.map((entry) => entry.name));
        if (legacy) storage(event, frame, granted);
        else dispatch(event.data as CapRequest, frame, granted, list);
      };
      const refuse = (error: unknown) => {
        const shaped = shapeError(error);
        if (legacy) {
          const request = event.data as StorageRequest;
          frame.postMessage({ channel: STORAGE_REPLY_CHANNEL, token: request.token, id: request.id, ok: false, error: shaped } satisfies StorageReply, '*');
        } else {
          const request = event.data as CapRequest;
          frame.postMessage({ channel: CAP_REPLY_CHANNEL, token: request.token, id: request.id, ok: false, error: shaped } satisfies CapReply, '*');
        }
      };

      let listed: ReturnType<CapabilityHostOptions['manifest']>;
      try {
        listed = options.manifest();
      } catch (error) {
        return refuse(error);
      }
      if (Array.isArray(listed)) run(listed as readonly { name: string; config?: Record<string, unknown> }[]);
      else void Promise.resolve(listed).then(run, refuse);
    },

    dispose() {
      disposed = true;
      for (const unsubscribe of subs.values()) unsubscribe();
      subs.clear();
    },
  };
}
