/**
 * Paths inside a file source (ADR 0005, `files`). The page names a path as a string; this is the ONE
 * place that string becomes something an adapter may use, and everything it refuses is refused for
 * every adapter alike, so a new source cannot forget a rule.
 *
 * A path is `a/b/c`: relative, `/`-separated, no empty segment, no `.` or `..`, no backslash, no NUL or
 * other control character, no drive letter. The empty path is the source root. A single trailing `/`
 * is tolerated and dropped (a folder written as `src/`). Names are NOT decoded or normalised: `%2e%2e`
 * and a fullwidth `..` are ordinary file names, which is exactly why no adapter may decode them either.
 *
 * Refusal is `bad_request` (a malformed path is a bug in the calling code); a well-formed path that
 * names nothing, or something denied, is `not_found` and is decided by the adapter and `deny.ts`.
 */

import { fileError } from './errors.ts';

export const MAX_SOURCE_PATH_BYTES = 1024;
export const MAX_SOURCE_SEGMENT_BYTES = 255;

const ENCODER = new TextEncoder();

/** C0 and C1 controls, DEL, and the two Unicode line separators: never part of a file name we serve. */
function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

export function parseSourcePath(input: unknown): readonly string[] {
  if (input === undefined || input === null || input === '') return [];
  if (typeof input !== 'string') throw fileError('bad_request', 'path is a string');
  if (ENCODER.encode(input).length > MAX_SOURCE_PATH_BYTES) throw fileError('bad_request', `path is at most ${MAX_SOURCE_PATH_BYTES} bytes`);
  if (input.includes('\u0000')) throw fileError('bad_request', 'path contains a NUL byte');
  if (hasControl(input)) throw fileError('bad_request', 'path contains a control character');
  if (input.includes('\\')) throw fileError('bad_request', 'path uses "/" as its separator, not a backslash');
  if (input.startsWith('/')) throw fileError('bad_request', 'path is relative to the source root; it cannot start with "/"');
  if (/^[A-Za-z]:/.test(input)) throw fileError('bad_request', 'path is relative to the source root; a drive letter is not allowed');
  const trimmed = input.endsWith('/') ? input.slice(0, -1) : input;
  if (trimmed === '') throw fileError('bad_request', 'path is empty after its trailing slash');
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (segment === '') throw fileError('bad_request', 'path has an empty segment ("//")');
    if (/^\.+$/.test(segment)) throw fileError('bad_request', 'path may not contain "." or ".." segments');
    if (ENCODER.encode(segment).length > MAX_SOURCE_SEGMENT_BYTES) throw fileError('bad_request', `a path segment is at most ${MAX_SOURCE_SEGMENT_BYTES} bytes`);
  }
  return segments;
}

export const joinSourcePath = (segments: readonly string[]): string => segments.join('/');

export const sourceBasename = (segments: readonly string[]): string => segments[segments.length - 1] ?? '';

/** Compare two entry paths byte-wise by segment, the order every adapter lists in. */
export const comparePaths = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
