/**
 * Paging for listings. Adapters walk a source however they like, but paging is the same everywhere:
 * sorted by path, an opaque cursor that records the offset and WHAT it was a cursor for, and a cap of
 * 500 per page. Stateless on purpose: nothing is held between calls, so a cursor cannot leak memory or
 * be replayed against a different folder (`bad_request` if it is).
 */

import { decodeBase64Url, encodeBase64Url } from '../base64url.ts';
import { fileError } from './errors.ts';
import { MAX_LIST_PAGE } from './limits.ts';
import { comparePaths } from './paths.ts';

export interface ListedEntry {
  readonly path: string;
  readonly isDirectory: boolean;
  readonly size: number;
  readonly createdAt?: string;
}

// The cursor embeds the folder path, and a path may hold any Unicode. `btoa` only takes Latin-1 and
// throws on a folder like 日本語, so the JSON goes through UTF-8 bytes first (the shared helper). For
// ASCII paths the bytes are identical to what a bare btoa produced; a cursor containing Latin-1
// characters from before this change would not decode, but none shipped (nothing was published) and a
// cursor only lives as long as one paging session.
const b64url = encodeBase64Url;
const unb64url = decodeBase64Url;

/** What the cursor is bound to: the folder and whether the listing is recursive. */
const bind = (path: string, recursive: boolean): string => `${recursive ? 'r' : 'f'}:${path}`;

export function encodeCursor(offset: number, path: string, recursive: boolean): string {
  return b64url(JSON.stringify({ o: offset, k: bind(path, recursive) }));
}

export function decodeCursor(cursor: unknown, path: string, recursive: boolean): number {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  if (typeof cursor !== 'string' || cursor.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw fileError('bad_request', 'cursor is malformed');
  try {
    const parsed = JSON.parse(unb64url(cursor)) as { o?: unknown; k?: unknown };
    if (typeof parsed.o !== 'number' || !Number.isInteger(parsed.o) || parsed.o < 0 || parsed.k !== bind(path, recursive)) throw new Error('bad');
    return parsed.o;
  } catch {
    throw fileError('bad_request', 'cursor is malformed, or belongs to a different listing');
  }
}

export function normaliseListOptions(options: { path?: unknown; recursive?: unknown; cursor?: unknown } | undefined): {
  path: unknown;
  recursive: boolean;
  cursor: unknown;
} {
  const o = options ?? {};
  if (o.recursive !== undefined && typeof o.recursive !== 'boolean') throw fileError('bad_request', 'recursive is true or false');
  return { path: o.path, recursive: o.recursive === true, cursor: o.cursor };
}

/** Sort, cut one page, and mint the next cursor when more remain. */
export function pageOf(
  entries: readonly ListedEntry[],
  at: { path: string; recursive: boolean; cursor: unknown },
  pageSize = MAX_LIST_PAGE,
): { entries: ListedEntry[]; cursor?: string } {
  const sorted = [...entries].sort((a, b) => comparePaths(a.path, b.path));
  const offset = decodeCursor(at.cursor, at.path, at.recursive);
  const page = sorted.slice(offset, offset + Math.min(pageSize, MAX_LIST_PAGE));
  const next = offset + page.length;
  return next < sorted.length ? { entries: page, cursor: encodeCursor(next, at.path, at.recursive) } : { entries: page };
}

/** Validate `offset` and `length` of a read against the file size. */
export function readWindow(
  options: { offset?: unknown; length?: unknown } | undefined,
  size: number,
  maxLength: number,
): { offset: number; length: number } {
  const o = options ?? {};
  const intOr = (v: unknown, name: string, fallback: number): number => {
    if (v === undefined || v === null) return fallback;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw fileError('bad_request', `${name} is a non-negative integer`);
    return v;
  };
  const offset = intOr(o.offset, 'offset', 0);
  const asked = intOr(o.length, 'length', maxLength);
  if (asked > maxLength) throw fileError('bad_request', `length is at most ${maxLength} bytes`);
  if (offset > size) throw fileError('bad_request', 'offset is past the end of the file');
  return { offset, length: Math.min(asked, size - offset) };
}
