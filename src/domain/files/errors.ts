/**
 * Errors from a file source, in the contract's vocabulary (`not_found`, `bad_request`, `changed`,
 * `too_large`, `rate_limited`). They are `DomainError`s so the HTTP layer already knows their status,
 * and carry the contract's code as `detail.fileCode` so the page-side namespace can restore it.
 *
 * A viewer who may not read a source gets `not_found` from every call, and so does a path that names
 * nothing or something the deny-list hides: the two are deliberately indistinguishable.
 */

import { DomainError, type DomainErrorCode } from '../errors.ts';

export type FileErrorCode = 'not_found' | 'bad_request' | 'changed' | 'too_large' | 'rate_limited';

const DOMAIN: Record<FileErrorCode, DomainErrorCode> = {
  not_found: 'not_found',
  bad_request: 'invalid',
  changed: 'conflict',
  too_large: 'quota_exceeded',
  rate_limited: 'resource_exhausted',
};

export function fileError(fileCode: FileErrorCode, message: string, extra: Record<string, unknown> = {}): DomainError {
  return new DomainError(DOMAIN[fileCode], message, { fileCode, ...extra });
}

export const NOT_FOUND_MESSAGE = 'No such file or folder';
export const notFoundFile = (): DomainError => fileError('not_found', NOT_FOUND_MESSAGE);
