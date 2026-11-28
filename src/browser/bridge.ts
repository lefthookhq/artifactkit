/**
 * The artifact side of the storage bridge: `globalThis.artifactkit.storage`, with the same shape as
 * `window.storage` so a page written against Anthropic's sandbox mostly works unchanged.
 *
 *   await artifactkit.storage.set('quiz:state', JSON.stringify(s));
 *   const row = await artifactkit.storage.get('quiz:state');   // { value, rev, updatedAt } | null
 *   await artifactkit.storage.delete('quiz:state');
 *   const keys = await artifactkit.storage.list('quiz:');      // [{ key, rev, bytes, updatedAt }]
 *
 * The page has no network and learns no URL or credential: every call is a `postMessage` to the
 * parent, answered by the chrome (see `host.ts`). Two guards, both necessary because the reply is
 * also just a message:
 *   - replies must come from `window.parent` (captured at install, not re-read per message);
 *   - replies must echo this install's random token AND a request id we actually sent, so a message
 *     from a previous page instance, or one the host never asked for, is ignored.
 */

import {
  STORAGE_CHANNEL,
  STORAGE_REPLY_CHANNEL,
  isStorageReply,
  type StorageReply,
  type StorageRequest,
} from './protocol.ts';

export interface StateRead {
  readonly value: string;
  readonly rev: number;
  readonly updatedAt: string;
}

export interface StateSummary {
  readonly key: string;
  readonly rev: number;
  readonly bytes: number;
  readonly updatedAt: string;
}

export interface ArtifactStorage {
  get(key: string, options?: { shared?: boolean }): Promise<StateRead | null>;
  set(key: string, value: string, options?: { shared?: boolean; expectRev?: number | null }): Promise<{ rev: number }>;
  delete(key: string, options?: { shared?: boolean }): Promise<boolean>;
  list(prefix?: string, options?: { shared?: boolean }): Promise<StateSummary[]>;
}

export interface BridgeOptions {
  /** Defaults to the real `window`. Injected in tests. */
  readonly view?: Window & typeof globalThis;
  /** How long to wait for the chrome before rejecting. */
  readonly timeoutMs?: number;
  /** Randomised per install; tests pass a fixed value. */
  readonly token?: string;
}

const randomToken = () =>
  globalThis.crypto?.randomUUID?.() ?? `t${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

export function installStorageBridge(options: BridgeOptions = {}): { storage: ArtifactStorage; dispose(): void } {
  const view = options.view ?? (globalThis as unknown as Window & typeof globalThis);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const token = options.token ?? randomToken();
  const parent = view.parent;

  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  let counter = 0;

  const onMessage = (event: MessageEvent) => {
    // The single most important check: a sibling frame, an opener, or a page that guessed the
    // channel must not be able to answer for the chrome.
    if (event.source !== parent) return;
    if (!isStorageReply(event.data)) return;
    const reply = event.data as StorageReply;
    if (reply.token !== token) return;
    const entry = pending.get(reply.id);
    if (!entry) return;
    pending.delete(reply.id);
    clearTimeout(entry.timer);
    if (reply.ok) entry.resolve(reply.result ?? null);
    else entry.reject(Object.assign(new Error(reply.error?.message ?? 'Storage request failed'), { code: reply.error?.code ?? 'error' }));
  };

  const listeners = view as unknown as {
    addEventListener(type: 'message', fn: (event: MessageEvent) => void): void;
    removeEventListener(type: 'message', fn: (event: MessageEvent) => void): void;
  };
  listeners.addEventListener('message', onMessage);

  const call = (op: StorageRequest['op'], fields: Partial<StorageRequest>): Promise<unknown> => {
    const id = `r${++counter}`;
    const request: StorageRequest = { channel: STORAGE_CHANNEL, token, id, op, ...fields };
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error('The viewer did not answer; artifact state is unavailable'), { code: 'timeout' }));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      // '*' is unavoidable: a sandboxed iframe's parent may itself have an opaque origin, and the
      // receiver checks `event.source` instead — which is the check that actually holds.
      parent.postMessage(request, '*');
    });
  };

  const storage: ArtifactStorage = {
    async get(key, opts) {
      const result = (await call('get', { key, shared: opts?.shared === true })) as StateRead | null;
      return result ?? null;
    },
    async set(key, value, opts) {
      const fields: { key: string; value: string; shared: boolean; expectRev?: number | null } = {
        key,
        value,
        shared: opts?.shared === true,
        ...(opts && 'expectRev' in opts ? { expectRev: opts.expectRev ?? null } : {}),
      };
      return (await call('set', fields)) as { rev: number };
    },
    async delete(key, opts) {
      return (await call('delete', { key, shared: opts?.shared === true })) as boolean;
    },
    async list(prefix, opts) {
      return (await call('list', { prefix: prefix ?? '', shared: opts?.shared === true })) as StateSummary[];
    },
  };

  return {
    storage,
    dispose() {
      listeners.removeEventListener('message', onMessage);
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(Object.assign(new Error('The bridge was disposed'), { code: 'disposed' }));
      }
      pending.clear();
    },
  };
}
