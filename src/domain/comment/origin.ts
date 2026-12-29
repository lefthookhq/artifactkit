/**
 * CommentOrigin: the declared provenance of a comment (ADR 0010).
 *
 * DECLARED, NOT VERIFIED. The caller supplies it; the kit bounds it, carries it faithfully and shows it
 * as "reported by the agent". Nothing may ever grant a right because of an origin: authorization comes
 * from the authenticated principal and the artifact's access settings, exactly as for a human comment.
 *
 * Every field is plain text. Violations are rejected, never truncated or repaired, so a stored origin is
 * always exactly what the caller sent (after surrounding whitespace is trimmed).
 */

import { invalid } from '../errors.ts';

export interface CommentOrigin {
  /** Closed set today; room for 'automation', 'import'. */
  readonly kind: 'agent';
  /** The model or product, e.g. "Claude Fable 5.2". 1-64 characters. */
  readonly agent: string;
  /** Where it ran, e.g. "Claude Code", "scheduled routine". 1-64 characters. */
  readonly client?: string;
  /** Opaque session or run identifier. 1-128 characters of [A-Za-z0-9._:-]. */
  readonly session?: string;
  /** Why it is commenting: the task, in a sentence. 1-500 characters, plain text. */
  readonly context?: string;
}

export const ORIGIN_LIMITS = { agent: 64, client: 64, session: 128, context: 500 } as const;
export const ORIGIN_SESSION_PATTERN = /^[A-Za-z0-9._:-]+$/;

const ORIGIN_KEYS: ReadonlySet<string> = new Set(['kind', 'agent', 'client', 'session', 'context']);

/**
 * Control characters (C0, DEL, C1), line/paragraph separators, zero-width characters and bidirectional
 * overrides/isolates. The last group lets a string render differently from how it reads, which is a
 * spoofing tool in a label whose job is to say who is speaking.
 */
export const FORBIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function text(source: Record<string, unknown>, field: 'agent' | 'client' | 'session' | 'context', required: boolean): string | undefined {
  const raw = source[field];
  if (raw === undefined || raw === null) {
    if (required) throw invalid(`origin.${field} is required`, { field });
    return undefined;
  }
  if (typeof raw !== 'string') throw invalid(`origin.${field} must be a string`, { field });
  const value = raw.trim();
  const max = ORIGIN_LIMITS[field];
  const length = [...value].length;
  if (length < 1) throw invalid(`origin.${field} cannot be empty`, { field });
  if (length > max) throw invalid(`origin.${field} is limited to ${max} characters`, { field, max });
  if (FORBIDDEN_CHARS.test(value)) throw invalid(`origin.${field} must be plain text without control characters`, { field });
  if (field === 'session' && !ORIGIN_SESSION_PATTERN.test(value)) {
    throw invalid('origin.session may contain only letters, digits and . _ : -', { field });
  }
  return value;
}

/**
 * Validate a declared origin. `null`/`undefined` mean "no origin" (a human comment) and return `null`.
 * Anything else must be a well-formed agent origin or the call throws `invalid`.
 */
export function validateOrigin(input: unknown): CommentOrigin | null {
  if (input === undefined || input === null) return null;
  if (!isRecord(input)) throw invalid('origin must be an object');
  for (const key of Object.keys(input)) {
    if (!ORIGIN_KEYS.has(key)) throw invalid(`origin has an unknown field: ${key}`, { field: key });
  }
  if (input.kind !== 'agent') throw invalid('origin.kind must be "agent"', { field: 'kind' });
  const agent = text(input, 'agent', true)!;
  const client = text(input, 'client', false);
  const session = text(input, 'session', false);
  const context = text(input, 'context', false);
  return Object.freeze({
    kind: 'agent' as const,
    agent,
    ...(client === undefined ? {} : { client }),
    ...(session === undefined ? {} : { session }),
    ...(context === undefined ? {} : { context }),
  });
}

/**
 * Read an origin back from storage. Lenient by design: a thread must stay readable even if a row was
 * written by something older or stricter. Missing or malformed data reads as `null` (human).
 */
export function readOrigin(stored: unknown): CommentOrigin | null {
  if (typeof stored === 'string') {
    try { stored = JSON.parse(stored); } catch { return null; }
  }
  try { return validateOrigin(stored); } catch { return null; }
}
