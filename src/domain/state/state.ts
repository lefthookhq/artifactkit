/**
 * Artifact state: the small key-value store a page keeps its own data in.
 *
 * This is the shape Anthropic's artifacts get as `window.storage`, and the reason it exists at all is
 * that an artifact cannot reach the network — so anything stateful has to be written by the trusted
 * chrome on the page's behalf. See `docs/state.md`.
 *
 * Two scopes, never merged:
 *   personal:<principal>  the person looking at the artifact
 *   shared                everyone who can see the artifact
 *
 * Everything here is pure: caps, key syntax, and the value/limit checks. The store, the HTTP surface
 * and the postMessage bridge are adapters around it.
 */

import { invalid } from '../errors.ts';

export interface StateLimits {
  /** Largest single value. A JSON document, not a file. */
  readonly maxValueBytes: number;
  /** Largest total across every scope of one artifact. */
  readonly maxArtifactBytes: number;
  readonly maxKeyLength: number;
  /** Keys per scope, per artifact. */
  readonly maxKeysPerScope: number;
}

/**
 * 256 KB a value and 20 MB an artifact: the same order as `window.storage`, and small enough that a
 * page cannot use the store as free hosting for a download.
 */
export const DEFAULT_STATE_LIMITS: StateLimits = {
  maxValueBytes: 256 * 1024,
  maxArtifactBytes: 20 * 1024 * 1024,
  maxKeyLength: 256,
  maxKeysPerScope: 1000,
};

export type StateScope = { readonly kind: 'personal'; readonly principal: string } | { readonly kind: 'shared' };

/** The stored form of a scope. One string, so adapters key on it without knowing the union. */
export function scopeId(scope: StateScope): string {
  return scope.kind === 'shared' ? 'shared' : `personal:${scope.principal}`;
}

export interface StateEntry {
  readonly artifactId: string;
  readonly scope: string;
  readonly key: string;
  readonly value: string;
  /** Monotonic per entry; what `If-Match` compares against. */
  readonly rev: number;
  readonly bytes: number;
  readonly updatedAt: string;
}

export interface StateSummary {
  readonly key: string;
  readonly rev: number;
  readonly bytes: number;
  readonly updatedAt: string;
}

/** Printable, no whitespace, no separators that a prefix listing or a URL path would be ambiguous on. */
const KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export function assertKey(key: string, limits: StateLimits = DEFAULT_STATE_LIMITS): string {
  if (typeof key !== 'string' || key.length === 0) throw invalid('A state key is required', { key });
  if (key.length > limits.maxKeyLength) {
    throw invalid(`A state key is at most ${limits.maxKeyLength} characters`, { key, length: key.length });
  }
  if (!KEY.test(key)) {
    throw invalid('A state key may contain letters, digits, dot, underscore, colon and dash, and starts with a letter or digit', {
      key,
    });
  }
  return key;
}

export function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function assertValue(value: unknown, limits: StateLimits = DEFAULT_STATE_LIMITS): { value: string; bytes: number } {
  if (typeof value !== 'string') throw invalid('A state value must be a string; JSON-encode it yourself', { type: typeof value });
  const bytes = byteLength(value);
  if (bytes > limits.maxValueBytes) {
    throw invalid(`A state value is at most ${limits.maxValueBytes} bytes`, { bytes, limit: limits.maxValueBytes });
  }
  return { value, bytes };
}

/** Called before a write with the artifact's current total, so a page cannot exceed its budget quietly. */
export function assertQuota(currentBytes: number, incomingBytes: number, limits: StateLimits = DEFAULT_STATE_LIMITS): void {
  const total = currentBytes + incomingBytes;
  if (total > limits.maxArtifactBytes) {
    throw invalid(`This artifact's state is at most ${limits.maxArtifactBytes} bytes`, {
      currentBytes,
      incomingBytes,
      limit: limits.maxArtifactBytes,
    });
  }
}

/**
 * Who may read or write a scope. A page is always acting for the person viewing it, so it may write
 * its own personal scope; `shared` is writable by anyone who can see the artifact, which is what makes
 * a leaderboard work. Cross-person reads never happen: the bridge only asks for the caller's scope.
 */
export function assertScopeAccess(scope: StateScope, principal: string, artifactShared: boolean): void {
  if (scope.kind === 'personal' && scope.principal !== principal) {
    throw invalid('A personal scope belongs to one person', { scope: scopeId(scope) });
  }
  if (scope.kind === 'shared' && !artifactShared) {
    throw invalid('This artifact is not shared, so it has no shared state', {});
  }
}
