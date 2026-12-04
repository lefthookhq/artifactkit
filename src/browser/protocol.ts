/**
 * The postMessage contract between an artifact (untrusted, `connect-src 'none'`, opaque origin) and
 * the viewer chrome (trusted, holds the session).
 *
 * Shared by both sides so the wire format cannot drift: `bridge.ts` runs inside the artifact,
 * `host.ts` runs in the chrome.
 */

export const STORAGE_CHANNEL = 'artifactkit.storage';
export const STORAGE_REPLY_CHANNEL = 'artifactkit.storage.reply';

/** A page's install token is a UUID; the chrome echoes it and keys subscriptions on it, so it is bounded. */
export const MAX_TOKEN_LENGTH = 128;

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
  if (typeof message.token !== 'string' || message.token.length === 0 || message.token.length > MAX_TOKEN_LENGTH) return false;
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

/* ── The one capability channel (ADR 0007) ────────────────────────────────
 *
 * Every capability rides one pair of channels instead of one per feature. Same discipline as the
 * storage channel above, because the reply is also just a message: the page accepts a reply only from
 * `window.parent` and only if it echoes this install's token and a request id it actually sent; the
 * chrome accepts a request only from the frame it mounted.
 *
 *   page   --{cap, op, args, id, token}-->           chrome  (artifactkit.cap)
 *   page   <--{ok, result | error{code,message}}--   chrome  (artifactkit.cap.reply)
 *   page   <--{sub, kind: data|error|end, ...}--     chrome  (artifactkit.cap.event: snapshots etc.)
 *
 * `artifactkit.storage` keeps working: the host also answers the old channel by routing it to the
 * `storage` capability, and the page-side compat layer exposes `window.storage` over this channel.
 */

export const CAP_CHANNEL = 'artifactkit.cap';
export const CAP_REPLY_CHANNEL = 'artifactkit.cap.reply';
export const CAP_EVENT_CHANNEL = 'artifactkit.cap.event';

export interface CapRequest {
  readonly channel: typeof CAP_CHANNEL;
  readonly token: string;
  readonly id: string;
  /** Capability name, or `runtime` for the manifest. */
  readonly cap: string;
  readonly op: string;
  readonly args?: Record<string, unknown>;
  /** Open a subscription: the reply confirms it, then events carry `sub: id`. */
  readonly subscribe?: boolean;
}

export interface CapError {
  readonly code: string;
  readonly message: string;
  /** Machine-readable extras (the live version on a conflict). */
  readonly detail?: Record<string, unknown>;
}

export interface CapReply {
  readonly channel: typeof CAP_REPLY_CHANNEL;
  readonly token: string;
  readonly id: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: CapError;
}

export interface CapEvent {
  readonly channel: typeof CAP_EVENT_CHANNEL;
  readonly token: string;
  /** The id of the request that opened the subscription. */
  readonly sub: string;
  readonly kind: 'data' | 'error' | 'end';
  readonly data?: unknown;
  readonly error?: CapError;
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

export function isCapRequest(value: unknown): value is CapRequest {
  if (!record(value) || value.channel !== CAP_CHANNEL) return false;
  return (
    typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 64 &&
    typeof value.token === 'string' && value.token.length > 0 && value.token.length <= MAX_TOKEN_LENGTH &&
    typeof value.cap === 'string' && value.cap.length > 0 && value.cap.length <= 64 &&
    typeof value.op === 'string' && value.op.length > 0 && value.op.length <= 64 &&
    (value.args === undefined || (record(value.args) && !Array.isArray(value.args)))
  );
}

export function isCapReply(value: unknown): value is CapReply {
  return record(value) && value.channel === CAP_REPLY_CHANNEL && typeof value.id === 'string' && typeof value.token === 'string' && typeof value.ok === 'boolean';
}

export function isCapEvent(value: unknown): value is CapEvent {
  return (
    record(value) && value.channel === CAP_EVENT_CHANNEL && typeof value.sub === 'string' && typeof value.token === 'string' &&
    (value.kind === 'data' || value.kind === 'error' || value.kind === 'end')
  );
}
