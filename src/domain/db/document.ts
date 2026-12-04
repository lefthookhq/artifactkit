/**
 * What a stored document is, and how `update` merges into one.
 *
 * Bodies are plain JSON objects: no arrays or scalars at the top level, at most 256 KiB serialised and
 * 32 levels deep (Claude's limits). `update` merges nested objects and replaces everything else
 * wholesale; `{ __delete__: true }` as a value removes that field, which is the only way to delete a
 * key through a merge.
 */

import { invalid } from '../errors.ts';

export const MAX_DOC_BYTES = 256 * 1024;
export const MAX_DEPTH = 32;
export const DELETE_MARKER = '__delete__';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export interface StoredDoc {
  readonly path: string;
  readonly data: JsonObject;
  /** Monotonic per document, starting at 1. What `if_version` compares. */
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

const isPlain = (value: unknown): value is { [key: string]: unknown } =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function depthOf(value: unknown, depth = 1): number {
  if (typeof value !== 'object' || value === null) return depth;
  let deepest = depth;
  for (const child of Array.isArray(value) ? value : Object.values(value)) deepest = Math.max(deepest, depthOf(child, depth + 1));
  return deepest;
}

/** Validate a body for `set`: JSON-safe, an object, inside the limits. Returns the normalised copy. */
export function assertBody(data: unknown, options: { allowDeleteMarker?: boolean } = {}): JsonObject {
  if (!isPlain(data)) throw invalid('A document body is a JSON object, not an array or a scalar', { type: Array.isArray(data) ? 'array' : typeof data });
  let text: string;
  try {
    text = JSON.stringify(data);
  } catch {
    throw invalid('A document body must be plain JSON (no cycles, bigint or functions)');
  }
  const normalised = JSON.parse(text) as JsonObject;
  if (new TextEncoder().encode(text).length > MAX_DOC_BYTES) {
    throw invalid(`A document is at most ${MAX_DOC_BYTES / 1024} KiB serialised`, { bytes: text.length });
  }
  if (depthOf(normalised) > MAX_DEPTH) throw invalid(`A document is at most ${MAX_DEPTH} levels deep`);
  if (!options.allowDeleteMarker && hasMarker(normalised)) {
    throw invalid(`"${DELETE_MARKER}" only means something inside update(); set() replaces the whole document, so just omit the field`);
  }
  return normalised;
}

const isMarker = (value: unknown): boolean => isPlain(value) && value[DELETE_MARKER] === true && Object.keys(value).length === 1;

function hasMarker(value: unknown): boolean {
  if (isMarker(value)) return true;
  if (Array.isArray(value)) return value.some(hasMarker);
  return isPlain(value) && Object.values(value).some(hasMarker);
}

/** Merge a patch into a body. Objects merge recursively; arrays and scalars replace. */
export function mergeBody(current: JsonObject, patch: JsonObject): JsonObject {
  const out: JsonObject = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (isMarker(value)) {
      delete out[key];
    } else if (isPlain(value) && isPlain(out[key])) {
      out[key] = mergeBody(out[key] as JsonObject, value as JsonObject);
    } else {
      out[key] = stripMarkers(value as Json);
    }
  }
  return out;
}

function stripMarkers(value: Json): Json {
  if (Array.isArray(value)) return value.map(stripMarkers);
  if (isPlain(value)) {
    const out: JsonObject = {};
    for (const [key, child] of Object.entries(value)) if (!isMarker(child)) out[key] = stripMarkers(child as Json);
    return out;
  }
  return value;
}

/** Read a dotted field path (`a.b.c`) from a body, for `str_replace` and top-level query fields. */
export function readField(data: JsonObject, field: string): Json | undefined {
  let cursor: unknown = data;
  for (const part of field.split('.')) {
    if (!isPlain(cursor) || !(part in cursor)) return undefined;
    cursor = cursor[part];
  }
  return cursor as Json;
}

export function writeField(data: JsonObject, field: string, value: Json): JsonObject {
  const [head, ...rest] = field.split('.');
  if (head === undefined || head === '') throw invalid('A field path is required');
  if (rest.length === 0) return { ...data, [head]: value };
  const child = isPlain(data[head]) ? (data[head] as JsonObject) : {};
  return { ...data, [head]: writeField(child, rest.join('.'), value) };
}
