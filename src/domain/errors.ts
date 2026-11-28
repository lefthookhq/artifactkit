/**
 * One error type for the whole domain. `code` is what adapters (HTTP, MCP, CLI) map onto their own
 * vocabulary — the domain never imports a framework, so it cannot know about status codes.
 */
export type DomainErrorCode = 'invalid' | 'conflict' | 'not_found' | 'forbidden' | 'unsupported';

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
