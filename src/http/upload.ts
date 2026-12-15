/**
 * Driving adapter: the upload route behind one-time tickets (see `application/upload.ts`).
 *
 *   PUT /api/artifacts/{id|new}/upload/{ticket}     body = the page; no Authorization header needed
 *
 * The ticket is the credential, so this route runs BEFORE normal authentication in the API handler and
 * answers only to a valid ticket. The body is read through a hard byte cap (never `request.text()`,
 * which would buffer an unbounded body) and decoded as strict UTF-8.
 */

import { invalid, quotaExceeded } from '../domain/errors.ts';
import { redeemUpload } from '../application/upload.ts';
import { noteFields } from '../application/page-policy.ts';
import type { Deps } from '../application/artifacts.ts';
import type { ArtifactMeta } from '../domain/artifact/artifact.ts';
import { errorResponse, fail, json } from './json.ts';

export const UPLOAD_PATH = /^\/api\/artifacts\/([^/]+)\/upload\/([^/]+)$/;

export async function readBounded(request: Request, maxBytes: number): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw quotaExceeded(`The upload is over the ${maxBytes} byte limit`, { maxBytes });
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw invalid('The upload is not valid UTF-8 text');
  }
}

export async function handleUpload(
  deps: Deps,
  request: Request,
  match: RegExpExecArray,
  render: (meta: ArtifactMeta) => Record<string, unknown>,
): Promise<Response> {
  if (request.method.toUpperCase() !== 'PUT') return fail(405, 'method_not_allowed', 'PUT the page to this URL');
  try {
    const length = request.headers.get('content-length');
    const result = await redeemUpload(deps, {
      scope: decodeURIComponent(match[1] as string),
      ticket: decodeURIComponent(match[2] as string),
      declaredBytes: length !== null && /^\d{1,12}$/.test(length) ? Number(length) : null,
      read: (maxBytes) => readBounded(request, maxBytes),
    });
    return json({ operation: result.operation, ...render(result.meta), ...noteFields(result.notes) }, result.operation === 'publish' ? 201 : 200);
  } catch (error) {
    return errorResponse(error);
  }
}
