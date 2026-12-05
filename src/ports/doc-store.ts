/**
 * The document layer under the `db` capability (ADR 0007). One store per artifact: JSON documents at
 * slash-separated paths, each with a monotonic `version`.
 *
 * Like `ArtifactStore`, an implementation declares what it can actually promise instead of
 * pretending. The application layer changes behaviour accordingly: with `nativeQuery` it pushes a
 * query down, without it it scans a collection (bounded by `maxDocsPerCollection`); with
 * `atomicBatch` a batch is all-or-nothing, without it a failure part-way leaves earlier writes in
 * place and says how many.
 */

import type { StoredDoc } from '../domain/db/document.ts';
import type { MutationOptions, MutationStore } from './index.ts';
import type { Query } from '../domain/db/query.ts';

export interface DocStoreCapabilities {
  /** Can `query` evaluate where/orderBy/limit itself? */
  readonly nativeQuery: boolean;
  /** Is `batch` all-or-nothing? */
  readonly atomicBatch: boolean;
  /** Does `put`/`remove` with an expected version refuse a stale write atomically? */
  readonly atomicConditionalWrite: boolean;
  /** Largest collection the store will scan for a query. Past it, a query is `resource_exhausted`. */
  readonly maxDocsPerCollection: number;
}

export type DocWrite =
  | { readonly op: 'put'; readonly doc: StoredDoc; readonly expectVersion?: number | null }
  | { readonly op: 'remove'; readonly path: string; readonly expectVersion?: number };

export interface DocStore extends MutationStore {
  readonly capabilities: DocStoreCapabilities;
  get(artifactId: string, path: string): Promise<StoredDoc | null>;
  /**
   * Write a document. `expectVersion` means "only if the stored version is this value"; `null` means
   * "only if absent". Returns false when the condition lost. A store without atomic conditional
   * writes throws `unsupported` rather than ignoring the condition.
   */
  put(artifactId: string, doc: StoredDoc, options?: MutationOptions & { readonly expectVersion?: number | null }): Promise<boolean>;
  remove(artifactId: string, path: string, options?: MutationOptions & { readonly expectVersion?: number }): Promise<boolean>;
  /** Every document directly in one collection, in no particular order. */
  list(artifactId: string, collectionPath: string): Promise<StoredDoc[]>;
  /**
   * Present when `nativeQuery`. The application runs the same query over whatever this returns (it
   * filters by per-document read rules first), so the result must be safe for that second pass:
   * every document the evaluator would return for the page, in evaluator order, plus the one after
   * the page (so a next cursor can be computed). A cursor is the last row's sort tuple (the ordered
   * field's value, or `missing`, then the id), and the result starts STRICTLY after that tuple whether or
   * not the cursor's own document still exists or matches: it is a position in the order, not a
   * pointer to a row. (A store that still includes the cursor row is tolerated; the evaluator drops
   * it.) A store that cannot answer a query exactly may return every document that can still
   * match, in any order; the application's evaluator then does the rest. Because visibility is
   * decided after the store has cut its page, the application may call again with a larger `limit`
   * (same cursor) when unreadable documents left the page short; return the same ordering each time.
   */
  query?(artifactId: string, collectionPath: string, query: Query): Promise<StoredDoc[]>;
  /** Present when the store can apply several writes in one step; see `atomicBatch`. */
  batch?(artifactId: string, writes: readonly DocWrite[], options?: MutationOptions): Promise<boolean>;
  /** Optional: how many documents sit directly in one collection, without reading them. */
  countIn?(artifactId: string, collectionPath: string): Promise<number>;
  /** Total documents in this artifact's database, for the database-wide cap. */
  count(artifactId: string): Promise<number>;
  /** Drop the whole database (the artifact was deleted). Returns how many documents went. */
  removeArtifact(artifactId: string): Promise<number>;
}
