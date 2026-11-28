/**
 * The postMessage contract between an artifact (untrusted, `connect-src 'none'`, opaque origin) and
 * the viewer chrome (trusted, holds the session).
 *
 * Shared by both sides so the wire format cannot drift: `bridge.ts` runs inside the artifact,
 * `host.ts` runs in the chrome.
 */

export const STORAGE_CHANNEL = 'artifactkit.storage';
export const STORAGE_REPLY_CHANNEL = 'artifactkit.storage.reply';

export type StorageOp = 'get' | 'set' | 'delete' | 'list';

export interface StorageRequest {
  readonly channel: typeof STORAGE_CHANNEL;
  readonly token: string;
  readonly id: string;
  readonly op: StorageOp;
  readonly key?: string;
  readonly value?: string;
  readonly prefix?: string;
  readonly shared?: boolean;
  readonly expectRev?: number | null;
}

export interface StorageError {
  readonly code: string;
  readonly message: string;
}

export interface StorageReply {
  readonly channel: typeof STORAGE_REPLY_CHANNEL;
  readonly token: string;
  readonly id: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: StorageError;
}

export function isStorageRequest(value: unknown): value is StorageRequest {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Partial<StorageRequest>;
  if (message.channel !== STORAGE_CHANNEL) return false;
  if (typeof message.id !== 'string' || message.id.length === 0 || message.id.length > 64) return false;
  if (typeof message.token !== 'string' || message.token.length === 0) return false;
  return message.op === 'get' || message.op === 'set' || message.op === 'delete' || message.op === 'list';
}

export function isStorageReply(value: unknown): value is StorageReply {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Partial<StorageReply>;
  return (
    message.channel === STORAGE_REPLY_CHANNEL &&
    typeof message.id === 'string' &&
    typeof message.token === 'string' &&
    typeof message.ok === 'boolean'
  );
}
