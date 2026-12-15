/**
 * One error type for the whole domain. `code` is what adapters (HTTP, MCP, CLI) map onto their own
 * vocabulary — the domain never imports a framework, so it cannot know about status codes.
 */
export type DomainErrorCode =
  | 'invalid'
  | 'conflict'
  | 'not_found'
  | 'forbidden'
  | 'unsupported'
  /** A comment named an anchor (`data-artifact-key`) that the target version does not contain. */
  | 'anchor_not_found'
  /** A cap is full (documents in the database); not transient. */
  | 'quota_exceeded'
  /** A budget (rows scanned, writes in a batch); narrow the call. */
  | 'resource_exhausted'
  /**
   * The host has paused writes (maintenance, a storage migration); reads still work. Transient: retry later.
   * `detail.retryAfterSeconds`, when present, is the host's own estimate.
   */
  | 'unavailable';

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  /** Machine-readable detail for callers that branch (e.g. the current version on a conflict). */
  readonly detail: Record<string, unknown>;

  constructor(code: DomainErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.detail = detail;
  }
}

export const invalid = (message: string, detail: Record<string, unknown> = {}) =>
  new DomainError('invalid', message, detail);
export const conflict = (message: string, detail: Record<string, unknown> = {}) =>
  new DomainError('conflict', message, detail);
export const notFound = (message: string, detail: Record<string, unknown> = {}) =>
  new DomainError('not_found', message, detail);
export const forbidden = (message: string, detail: Record<string, unknown> = {}) =>
  new DomainError('forbidden', message, detail);
/** The store cannot do what was asked (KV has no compare-and-set). Never a silent fallback. */
export const unsupported = (message: string, detail: Record<string, unknown> = {}) =>
  new DomainError('unsupported', message, detail);
export const anchorNotFound = (message: string, detail: Record<string, unknown> = {}) =>
  new DomainError('anchor_not_found', message, detail);
export const quotaExceeded = (message: string, detail: Record<string, unknown> = {}) =>
  new DomainError('quota_exceeded', message, detail);
export const resourceExhausted = (message: string, detail: Record<string, unknown> = {}) =>
  new DomainError('resource_exhausted', message, detail);
/** Writes are paused by the host. Reads are unaffected; the caller may retry. */
export const unavailable = (message: string, detail: Record<string, unknown> = {}) =>
  new DomainError('unavailable', message, detail);
