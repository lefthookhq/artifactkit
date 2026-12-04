/**
 * Failures a capability module reports with the page-facing code intact.
 *
 * The HTTP door knows only the domain's seven error codes, but the contract gives each capability its
 * own vocabulary (`not_permitted`, `needs_reauth`, `rate_limited`...) and a page branches on it. So a
 * module throws a `DomainError` whose domain code picks the best-fit HTTP status and whose
 * `detail.cap` carries the code the page will see, plus the hints it may act on. The chrome provider
 * reads `detail.cap`; the status is only for a person reading a network log.
 */

import { DomainError, type DomainErrorCode } from '../../domain/errors.ts';

export interface CapFailureInfo {
  /** The code in the capability's own vocabulary. */
  readonly code: string;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  readonly server?: string;
  /** `mcp` `tool_error`: the whole result envelope. */
  readonly result?: unknown;
  /** `sample`: the part of the answer a page may keep. */
  readonly text?: string;
}

export function capFailure(domain: DomainErrorCode, info: CapFailureInfo, message: string): DomainError {
  return new DomainError(domain, message, { cap: info });
}

/** Best-fit domain code for a capability code, so the HTTP status is not a lie. */
export function domainCodeFor(code: string): DomainErrorCode {
  switch (code) {
    case 'not_permitted': case 'not_in_manifest': case 'blocked_by_policy': case 'self_only': case 'not_granted':
    case 'capability_disabled': case 'needs_reauth': case 'approval_required': case 'consent_required':
      return 'forbidden';
    case 'server_not_connected': case 'server_not_found': case 'selection_required':
      return 'not_found';
    case 'invalid_argument': case 'invalid_request': case 'bad_request': case 'transform_error': case 'tool_error':
    case 'prompt_too_large': case 'image_rejected': case 'images_unavailable': case 'tools_unavailable':
      return 'invalid';
    case 'rate_limited': case 'limit_reached': case 'queue_overflow':
      return 'resource_exhausted';
    default:
      return 'unsupported';
  }
}

export const fail = (code: string, message: string, extra: Omit<CapFailureInfo, 'code'> = {}): DomainError =>
  capFailure(domainCodeFor(code), { code, ...extra }, message);
