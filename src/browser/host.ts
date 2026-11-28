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

import { STORAGE_REPLY_CHANNEL, isStorageRequest, type StorageRequest, type StorageReply } from './protocol.ts';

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
