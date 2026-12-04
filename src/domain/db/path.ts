/**
 * Document paths for the `db` capability. The grammar is Claude's, because a page written for it
 * must build the same refs here:
 *
 *   - slash-separated segments of letters, digits and `_ - . ~ : @ +`; never `.` or `..` alone
 *   - at most 200 bytes a segment, 1000 bytes and 16 segments a path
 *   - an EVEN number of segments names a document, an ODD number a collection
 *
 * The even/odd rule is the one agents get wrong, so the refusal says which side of it they landed on.
 */

import { invalid } from '../errors.ts';

export const MAX_SEGMENT_BYTES = 200;
export const MAX_PATH_BYTES = 1000;
export const MAX_SEGMENTS = 16;

const SEGMENT = /^[A-Za-z0-9_\-.~:@+]+$/;
const bytes = (s: string) => new TextEncoder().encode(s).length;

export function parseSegments(path: string): string[] {
  if (typeof path !== 'string') throw invalid('A db path is a string');
  const trimmed = path.replace(/^\/+|\/+$/g, '');
  if (trimmed === '') return [];
  if (bytes(trimmed) > MAX_PATH_BYTES) throw invalid(`A db path is at most ${MAX_PATH_BYTES} bytes`, { path });
  const segments = trimmed.split('/');
  if (segments.length > MAX_SEGMENTS) throw invalid(`A db path has at most ${MAX_SEGMENTS} segments`, { path, segments: segments.length });
  for (const segment of segments) {
    if (segment === '' ) throw invalid('A db path has an empty segment (a doubled slash)', { path });
    if (segment === '.' || segment === '..') throw invalid('A db path segment cannot be "." or ".."', { path });
    if (bytes(segment) > MAX_SEGMENT_BYTES) throw invalid(`A db path segment is at most ${MAX_SEGMENT_BYTES} bytes`, { path, segment });
    if (!SEGMENT.test(segment)) {
      throw invalid(`A db path segment uses letters, digits and _ - . ~ : @ + only; "${segment}" does not`, { path, segment });
    }
  }
  return segments;
}

export const isDocSegments = (segments: readonly string[]): boolean => segments.length > 0 && segments.length % 2 === 0;
export const isCollectionSegments = (segments: readonly string[]): boolean => segments.length % 2 === 1;

export function docSegments(path: string): string[] {
  const segments = parseSegments(path);
  if (!isDocSegments(segments)) {
    throw invalid(
      `"${path}" has ${segments.length} segment${segments.length === 1 ? '' : 's'}, so it names a collection. ` +
        'A document path has an even number (collection/doc, or collection/doc/subcollection/doc).',
      { path, segments: segments.length },
    );
  }
  return segments;
}

export function collectionSegments(path: string): string[] {
  const segments = parseSegments(path);
  if (!isCollectionSegments(segments)) {
    throw invalid(
      `"${path}" has ${segments.length} segments, so it names a document. ` +
        'A collection path has an odd number (tasks, or boards/b1/columns).',
      { path, segments: segments.length },
    );
  }
  return segments;
}

export const joinPath = (segments: readonly string[]): string => segments.join('/');
