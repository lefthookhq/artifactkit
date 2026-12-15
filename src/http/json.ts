/** Response helpers shared by the REST routes, so every route maps a domain error to the same status. */

import { toCode } from '../application/artifacts.ts';
import { DomainError } from '../domain/errors.ts';

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export const fail = (status: number, error: string, message: string, extra: Record<string, unknown> = {}): Response =>
  json({ error, message, ...extra }, status);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The one mapping from a thrown error to a response. Anything unrecognised is a 500 that leaks nothing. */
export function errorResponse(error: unknown): Response {
  const code = toCode(error);
  const detail = error instanceof DomainError ? error.detail : {};
  switch (code) {
    case 'not_found':
      return fail(404, 'not_found', messageOf(error), detail);
    case 'anchor_not_found':
      return fail(404, 'anchor_not_found', messageOf(error), detail);
    case 'forbidden':
      return fail(403, 'forbidden', messageOf(error), detail);
    case 'conflict':
      return fail(409, 'conflict', messageOf(error), detail);
    case 'invalid':
      return fail(400, 'invalid', messageOf(error), detail);
    case 'unsupported':
      return fail(501, 'unsupported', messageOf(error), detail);
    case 'quota_exceeded':
      return fail(413, 'quota_exceeded', messageOf(error), detail);
    case 'resource_exhausted':
      return fail(429, 'resource_exhausted', messageOf(error), detail);
    default:
      console.error('[artifactkit api]', error);
      return fail(500, 'internal', 'Unexpected error');
  }
}
