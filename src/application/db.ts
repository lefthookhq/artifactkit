/**
 * The `db` use cases (ADR 0007): documents and collections for one artifact, with the access rules,
 * the limits and the version guard in one place so every surface (the page's capability call, the
 * REST `/data` routes, the `artifact_data` MCP tool) enforces exactly the same thing.
 *
 * Decisions that are easy to get wrong:
 *  - A document the viewer may not read behaves exactly like one that does not exist (`exists: false`,
 *    omitted from queries). There is no "permission denied" on a read, by design: its absence must not
 *    leak that something is there.
 *  - A write the viewer may not make is `invalid` (Claude's `invalid_argument`), the same shape as a
 *    sibling's `{self}` subtree, so a page cannot probe for private paths by trying to write them.
 *  - Events carry the path and the version, never the value (ADR 0003).
 */

import {
  assertBody,
  mergeBody,
  readField,
  writeField,
  type Json,
  type JsonObject,
  type StoredDoc,
} from '../domain/db/document.ts';
import { collectionSegments, docSegments, joinPath, parseSegments } from '../domain/db/path.ts';
import { EMPTY_QUERY, parseQuery, runQuery, type Cursor, type Query } from '../domain/db/query.ts';
import { accessFor, resolveMe, type DbRule } from '../domain/db/rules.ts';
import { DomainError, conflict, invalid, quotaExceeded, resourceExhausted } from '../domain/errors.ts';
import { commitMutation } from './events.ts';
import type { ArtifactEvent, ArtifactId } from '../domain/artifact/artifact.ts';
import type { Level } from '../domain/level/level.ts';
import type { Clock, DocStore, DocWrite, EventSink, Lock } from '../ports/index.ts';

/** An artifact's whole database: Claude's documented cap, kept so pages behave the same. */
export const MAX_DOCS_PER_ARTIFACT = 25_000;
export const MAX_BATCH = 50;
const LEASE_FIELD = '__lease';
/**
 * How many times an unpinned write re-reads and retries when another writer got there first. Bounded
 * so a hot document ends in an honest `conflict` instead of a spin; far above what real contention on
 * one document needs, since every round lets at least one writer through.
 */
export const MAX_WRITE_ATTEMPTS = 32;

export interface DbDeps {
  readonly docs: DocStore;
  readonly clock: Clock;
  /** Optional: receives `artifact.data.changed`. */
  readonly events?: EventSink;
  /**
   * Optional in-process serialisation, used only when the store cannot refuse a stale write itself
   * (`atomicConditionalWrite: false`). A store that can is never locked: its own compare-and-set is the
   * guard, and it holds across processes where a lock does not.
   */
  readonly lock?: Lock;
}

/** Who is acting, at what level, under which rules. Built by the caller from the artifact's declaration. */
export interface DbActor {
  readonly artifactId: string;
  /** Null: an anonymous visitor, who has no data at all. */
  readonly principalId: string | null;
  readonly level: Level;
  readonly rules: readonly DbRule[];
}

export interface DocView {
  readonly id: string;
  readonly path: string;
  readonly exists: boolean;
  readonly data?: JsonObject;
  readonly version?: number;
  readonly updatedAt?: string;
}

export interface QueryResult {
  readonly docs: DocView[];
  readonly nextCursor?: Cursor;
}

export interface WriteOptions {
  /** A number pins the write to that version; null means "only if absent". Omitted is last-writer-wins. */
  readonly ifVersion?: number | null;
}

export type BatchOp =
  | { readonly op: 'set'; readonly path: string; readonly data: unknown; readonly ifVersion?: number | null }
  | { readonly op: 'update'; readonly path: string; readonly data: unknown; readonly ifVersion?: number | null }
  | { readonly op: 'delete'; readonly path: string; readonly ifVersion?: number };

export interface DbService {
  get(actor: DbActor, path: string): Promise<DocView>;
  query(actor: DbActor, collectionPath: string, query?: unknown): Promise<QueryResult>;
  set(actor: DbActor, path: string, data: unknown, options?: WriteOptions): Promise<{ path: string; version: number }>;
  update(actor: DbActor, path: string, data: unknown, options?: WriteOptions): Promise<{ path: string; version: number }>;
  delete(actor: DbActor, path: string, options?: { ifVersion?: number }): Promise<{ path: string; deleted: boolean }>;
  /** Replace one literal in one string field, exactly once. The shape agents use to fix a sentence. */
  strReplace(
    actor: DbActor,
    path: string,
    edit: { field: string; oldStr: string; newStr: string },
    options?: WriteOptions,
  ): Promise<{ path: string; version: number }>;
  batch(actor: DbActor, ops: readonly BatchOp[]): Promise<{ applied: number; results: { path: string; version: number | null }[] }>;
  acquire(
    actor: DbActor,
    path: string,
    options: { holder: string; ttlMs?: number; data?: unknown },
  ): Promise<{ acquired: boolean; version?: number; expiresAt?: string; holder?: string }>;
}

/** Add detail to a domain error without mutating the one a lower layer threw. */
const withDetail = (error: unknown, extra: Record<string, unknown>): unknown =>
  error instanceof DomainError ? new DomainError(error.code, error.message, { ...error.detail, ...extra }) : error;

const stripLease = (data: JsonObject): JsonObject => {
  if (!(LEASE_FIELD in data)) return data;
  const { [LEASE_FIELD]: _lease, ...rest } = data;
  return rest;
};

export function createDbService(deps: DbDeps): DbService {
  const now = () => deps.clock.now().toISOString();

  /** Segments after `me` resolution, and what this viewer may do there. */
  const locate = (actor: DbActor, path: string, kind: 'doc' | 'collection') => {
    const raw = kind === 'doc' ? docSegments(path) : collectionSegments(path);
    const segments = resolveMe(actor.rules, raw, actor.principalId);
    const access = accessFor(actor.rules, segments, { id: actor.principalId, level: actor.level });
    return { segments, path: joinPath(segments), access };
  };

  const view = (doc: StoredDoc): DocView => ({
    id: doc.path.slice(doc.path.lastIndexOf('/') + 1),
    path: doc.path,
    exists: true,
    data: stripLease(doc.data),
    version: doc.version,
    updatedAt: doc.updatedAt,
  });

  const missing = (path: string): DocView => ({ id: path.slice(path.lastIndexOf('/') + 1), path, exists: false });

  const change = (actor: DbActor, path: string, version: number): ArtifactEvent => ({
    type: 'artifact.data.changed',
    id: actor.artifactId as ArtifactId,
    path, version,
    ...(version === 0 ? { deleted: true } : {}),
    by: actor.principalId ?? 'anonymous',
  });

  const denyWrite = (path: string): never => {
    // The same refusal whether the path is someone else's private subtree or simply above this viewer's level.
    throw invalid(`This viewer cannot write "${path}" (below the write level for that path, or another person's private subtree)`, { path });
  };

  async function assertRoom(actor: DbActor, segments: readonly string[]): Promise<void> {
    const total = await deps.docs.count(actor.artifactId);
    if (total >= MAX_DOCS_PER_ARTIFACT) {
      throw quotaExceeded(`This artifact's database holds at most ${MAX_DOCS_PER_ARTIFACT} documents; delete some before creating more`, { limit: MAX_DOCS_PER_ARTIFACT });
    }
    const collection = joinPath(segments.slice(0, -1));
    // A native store counts in place; reading a whole collection to learn its size is a scan.
    const siblings = deps.docs.countIn
      ? await deps.docs.countIn(actor.artifactId, collection)
      : (await deps.docs.list(actor.artifactId, collection)).length;
    if (siblings >= deps.docs.capabilities.maxDocsPerCollection) {
      throw quotaExceeded(
        `This collection holds at most ${deps.docs.capabilities.maxDocsPerCollection} documents in this deployment; ` +
          'aggregate items into fewer documents or delete some',
        { limit: deps.docs.capabilities.maxDocsPerCollection },
      );
    }
  }

  /** Compute the next stored document for a write against the current one. Pure given `current`. */
  const next = (
    actor: DbActor,
    path: string,
    current: StoredDoc | null,
    body: JsonObject,
    ifVersion: number | null | undefined,
  ): StoredDoc => {
    if (ifVersion !== undefined && (current?.version ?? null) !== ifVersion) {
      throw conflict('This document changed since it was read; re-read it and retry', {
        path,
        expectedVersion: ifVersion,
        currentVersion: current?.version ?? null,
      });
    }
    const at = now();
    return {
      path,
      data: current && LEASE_FIELD in current.data ? { ...body, [LEASE_FIELD]: current.data[LEASE_FIELD] as Json } : body,
      version: (current?.version ?? 0) + 1,
      createdAt: current?.createdAt ?? at,
      updatedAt: at,
      updatedBy: actor.principalId ?? 'anonymous',
    };
  };

  const atomic = deps.docs.capabilities.atomicConditionalWrite;

  /**
   * Run a read-modify-write that a store without compare-and-set cannot protect on its own. One lock
   * per artifact, not per document, because a batch spans documents and must exclude the single
   * writes it overlaps. Stores with compare-and-set skip it entirely.
   */
  const serialised = <T>(artifactId: string, fn: () => Promise<T>): Promise<T> => (!atomic && deps.lock ? deps.lock(`db:${artifactId}`, fn) : fn());

  /**
   * Commit one document computed from `expect` (the version that was read; null for "absent"). Returns
   * false when the store saw a different version. Every write is conditional on what it was computed
   * from, even an unpinned one: an unconditional put would let two writers both derive version N + 1
   * from N, lose one of the merges and reuse the version. `pinned` only changes what a lost race means
   * to the caller (conflict, or re-read and try again), not how the write is made.
   */
  const commit = async (actor: DbActor, doc: StoredDoc, expect: number | null, created: boolean, pinned: boolean): Promise<boolean> => {
    if (created) await assertRoom(actor, doc.path.split('/'));
    // Store without compare-and-set: under the lock the check in `next` already held; without one the
    // caller asked for a pin, so hand it to the store, which says `unsupported` rather than ignoring it.
    const options = atomic || (pinned && !deps.lock) ? { expectVersion: expect } : {};
    return commitMutation(deps.docs, deps.events, [change(actor, doc.path, doc.version)], (batch) =>
      deps.docs.put(actor.artifactId, doc, { ...options, ...batch }));
  };

  const staleConflict = async (actor: DbActor, path: string, expected: number | null): Promise<never> => {
    const current = await deps.docs.get(actor.artifactId, path);
    throw conflict('This document changed since it was read; re-read it and retry', {
      path,
      expectedVersion: expected,
      currentVersion: current?.version ?? null,
    });
  };

  const writeOne = async (
    actor: DbActor,
    rawPath: string,
    build: (current: StoredDoc | null) => JsonObject,
    options: WriteOptions | undefined,
  ) => {
    const target = locate(actor, rawPath, 'doc');
    if (!target.access.write) denyWrite(target.path);
    const pinned = options?.ifVersion;
    return serialised(actor.artifactId, async () => {
      for (let attempt = 1; ; attempt += 1) {
        const current = await deps.docs.get(actor.artifactId, target.path);
        const doc = next(actor, target.path, current, build(current), pinned);
        const expect = pinned !== undefined ? pinned : (current?.version ?? null);
        if (await commit(actor, doc, expect, current === null, pinned !== undefined)) {
          return { path: target.path, version: doc.version };
        }
        if (pinned !== undefined) return staleConflict(actor, target.path, pinned);
        if (attempt >= MAX_WRITE_ATTEMPTS) {
          throw conflict('This document is being written too often to commit; retry shortly', { path: target.path, attempts: attempt });
        }
        // Someone else committed between our read and our write. Re-read: an update merges into THEIR
        // result, so nothing either writer sent is lost and the two get different versions.
      }
    });
  };

  return {
    async get(actor, path) {
      const target = locate(actor, path, 'doc');
      if (!target.access.read) return missing(target.path);
      const doc = await deps.docs.get(actor.artifactId, target.path);
      return doc ? view(doc) : missing(target.path);
    },

    async query(actor, collectionPath, rawQuery) {
      const target = locate(actor, collectionPath, 'collection');
      const query: Query = parseQuery(rawQuery ?? EMPTY_QUERY);
      const readable = (doc: StoredDoc) => accessFor(actor.rules, parseSegments(doc.path), { id: actor.principalId, level: actor.level }).read;
      let visible: StoredDoc[];
      if (deps.docs.query) {
        // The store cuts to the page before visibility is known, so unreadable documents inside that cut
        // would shrink the page (or empty it) while readable ones sit just beyond. Widen the window
        // until it holds a full page plus the lookahead, or the store has nothing more to give.
        const max = deps.docs.capabilities.maxDocsPerCollection;
        const slack = query.cursor ? 2 : 1;
        let window = query.limit;
        for (;;) {
          const all = await deps.docs.query(actor.artifactId, target.path, window === undefined ? query : { ...query, limit: window });
          visible = all.filter(readable);
          if (window === undefined || query.limit === undefined) break;
          const exhausted = all.length < window + slack;
          if (exhausted || visible.length >= query.limit + slack || window >= max) break;
          window = Math.min(window * 2, max);
        }
      } else {
        const all = await deps.docs.list(actor.artifactId, target.path);
        if (all.length > deps.docs.capabilities.maxDocsPerCollection) {
          throw resourceExhausted(
            `This collection has more than ${deps.docs.capabilities.maxDocsPerCollection} documents, which this deployment's store will not scan; narrow the path or aggregate documents`,
            { limit: deps.docs.capabilities.maxDocsPerCollection },
          );
        }
        // Visibility is per document: a deeper rule can open or close one subtree of a collection.
        visible = all.filter(readable);
      }
      const rows = visible.map((doc) => ({ id: doc.path.slice(doc.path.lastIndexOf('/') + 1), data: stripLease(doc.data), doc }));
      const ran = runQuery(rows, query);
      return { docs: ran.rows.map((row) => view(row.doc)), ...(ran.nextCursor ? { nextCursor: ran.nextCursor } : {}) };
    },

    set(actor, path, data, options) {
      const body = assertBody(data);
      return writeOne(actor, path, () => body, options);
    },

    update(actor, path, data, options) {
      const patch = assertBody(data, { allowDeleteMarker: true });
      return writeOne(
        actor,
        path,
        (current) => {
          if (!current) throw invalid('update() needs the document to exist; use set() to create it', { path });
          return assertBody(mergeBody(current.data, patch));
        },
        options,
      );
    },

    async delete(actor, path, options) {
      const target = locate(actor, path, 'doc');
      if (!target.access.write) denyWrite(target.path);
      const pin = options?.ifVersion;
      const removed = await serialised(actor.artifactId, async () => {
        const gone = await commitMutation(deps.docs, deps.events, [change(actor, target.path, 0)], (batch) =>
          deps.docs.remove(actor.artifactId, target.path, { ...batch, ...(pin === undefined ? {} : { expectVersion: pin }) }));
        if (pin !== undefined && !gone) {
          const current = await deps.docs.get(actor.artifactId, target.path);
          if (current) {
            throw conflict('This document changed since it was read; re-read it and retry', {
              path: target.path,
              expectedVersion: pin,
              currentVersion: current.version,
            });
          }
        }
        return gone;
      });
      return { path: target.path, deleted: removed };
    },

    strReplace(actor, path, edit, options) {
      return writeOne(
        actor,
        path,
        (current) => {
          if (!current) throw invalid('str_replace needs the document to exist', { path });
          const value = readField(current.data, edit.field);
          if (typeof value !== 'string') throw invalid(`Field "${edit.field}" is not a string in ${path}`, { path, field: edit.field });
          if (edit.oldStr === '') throw invalid('old_str is empty');
          const first = value.indexOf(edit.oldStr);
          if (first === -1) throw invalid(`old_str did not match anything in "${edit.field}"`, { path, field: edit.field });
          if (value.indexOf(edit.oldStr, first + edit.oldStr.length) !== -1) {
            throw invalid(`old_str matches "${edit.field}" more than once; include more context`, { path, field: edit.field });
          }
          const replaced = value.slice(0, first) + edit.newStr + value.slice(first + edit.oldStr.length);
          return assertBody(writeField(current.data, edit.field, replaced));
        },
        options,
      );
    },

    async batch(actor, ops) {
      if (ops.length === 0) throw invalid('A batch needs at least one operation');
      if (ops.length > MAX_BATCH) throw invalid(`A batch has at most ${MAX_BATCH} operations; this has ${ops.length}`, { limit: MAX_BATCH });

      type Result = { applied: number; results: { path: string; version: number | null }[] };
      const RETRY = Symbol('replan');
      const attempt = async (): Promise<Result | typeof RETRY> => {
        // Plan everything against an overlay first: validation, access and version checks all happen
        // before any write, so a bad operation never leaves the earlier ones applied.
        const overlay = new Map<string, StoredDoc | null>();
        const existed = new Map<string, boolean>();
        const current = async (path: string): Promise<StoredDoc | null> => {
          if (overlay.has(path)) return overlay.get(path) ?? null;
          const stored = await deps.docs.get(actor.artifactId, path);
          existed.set(path, stored !== null);
          return stored;
        };
        const planned: { write: DocWrite; path: string; version: number | null }[] = [];

        for (const [i, op] of ops.entries()) {
          try {
            const target = locate(actor, op.path, 'doc');
            if (!target.access.write) denyWrite(target.path);
            const before = await current(target.path);
            if (op.op === 'delete') {
              if (op.ifVersion !== undefined && (before?.version ?? null) !== op.ifVersion) {
                throw conflict('This document changed since it was read', { path: target.path, expectedVersion: op.ifVersion, currentVersion: before?.version ?? null });
              }
              overlay.set(target.path, null);
              if (before) planned.push({ write: { op: 'remove', path: target.path, ...(op.ifVersion === undefined || (!atomic && deps.lock) ? {} : { expectVersion: op.ifVersion }) }, path: target.path, version: null });
              continue;
            }
            const body =
              op.op === 'set'
                ? assertBody(op.data)
                : (() => {
                    if (!before) throw invalid('update needs the document to exist; use set to create it', { path: target.path });
                    return assertBody(mergeBody(before.data, assertBody(op.data, { allowDeleteMarker: true })));
                  })();
            const doc = next(actor, target.path, before, body, op.ifVersion);
            overlay.set(target.path, doc);
            // Every put commits against the version it was planned from, pinned or not (see `commit`).
            const expect = atomic ? (op.ifVersion !== undefined ? op.ifVersion : (before?.version ?? null)) : !deps.lock ? op.ifVersion : undefined;
            planned.push({
              write: { op: 'put', doc, ...(expect === undefined ? {} : { expectVersion: expect }) },
              path: target.path,
              version: doc.version,
            });
          } catch (error) {
            throw withDetail(error, { opIndex: i });
          }
        }

        // The artifact-wide cap is on what the store will hold AFTER the batch: net growth from the final
        // overlay against what existed, like the per-collection check below. A delete that makes room for
        // its replacement (or the same path recreated) is not growth.
        let netGrowth = 0;
        for (const [path, after] of overlay) netGrowth += (after === null ? 0 : 1) - (existed.get(path) ? 1 : 0);
        if (netGrowth > 0) {
          const total = await deps.docs.count(actor.artifactId);
          if (total + netGrowth > MAX_DOCS_PER_ARTIFACT) throw quotaExceeded(`This batch would exceed the ${MAX_DOCS_PER_ARTIFACT}-document cap`, { limit: MAX_DOCS_PER_ARTIFACT });
        }
        // The same per-collection cap a single write enforces: a collection past it cannot be queried at all.
        const growth = new Map<string, number>();
        for (const [path, after] of overlay) {
          const delta = (after === null ? 0 : 1) - (existed.get(path) ? 1 : 0);
          if (delta === 0) continue;
          const collection = path.slice(0, path.lastIndexOf('/'));
          growth.set(collection, (growth.get(collection) ?? 0) + delta);
        }
        for (const [collection, delta] of growth) {
          if (delta <= 0) continue;
          const limit = deps.docs.capabilities.maxDocsPerCollection;
          const siblings = deps.docs.countIn
            ? await deps.docs.countIn(actor.artifactId, collection)
            : (await deps.docs.list(actor.artifactId, collection)).length;
          if (siblings + delta > limit) {
            throw quotaExceeded(
              `This batch would leave "${collection}" with more than ${limit} documents in this deployment; aggregate items into fewer documents or delete some`,
              { limit, collection },
            );
          }
        }

        let applied = 0;
        if (deps.docs.batch && deps.docs.capabilities.atomicBatch) {
          const batch = deps.docs.batch.bind(deps.docs);
          const changes = planned.map((step) => change(actor, step.path, step.version ?? 0));
          const ok = await commitMutation(deps.docs, deps.events, changes, (options) =>
            batch(actor.artifactId, planned.map((p) => p.write), options));
          // Nothing was written, so re-planning against fresh reads is safe: a pinned op that really lost
          // fails the plan with its own conflict, an unpinned one simply merges into the winner.
          if (!ok) return RETRY;
          applied = planned.length;
        } else {
          // Not atomic on this store, and the result says so: how many landed before the failure.
          for (const step of planned) {
            try {
              const { write } = step;
              const changed = await commitMutation(deps.docs, deps.events, [change(actor, step.path, step.version ?? 0)], async (batch) => {
                const committed = write.op === 'put'
                  ? await deps.docs.put(actor.artifactId, write.doc, { ...batch, ...(write.expectVersion !== undefined && { expectVersion: write.expectVersion }) })
                  : await deps.docs.remove(actor.artifactId, write.path, { ...batch, ...(write.expectVersion !== undefined && { expectVersion: write.expectVersion }) });
                // An unconditional delete already achieved its requested result if the document vanished.
                if (committed || (write.op === 'remove' && write.expectVersion === undefined)) applied += 1;
                return committed;
              });
              if (!changed && (write.op === 'put' || write.expectVersion !== undefined)) {
                if (write.op === 'put' && applied === 0) return RETRY;
                throw conflict('A document in this batch changed while it was being applied', { path: step.path });
              }
            } catch (error) {
              throw withDetail(error, {
                applied,
                atomic: false,
                note: 'This store applies a batch in order and cannot roll back; the first `applied` operations are in place',
              });
            }
          }
        }
        return { applied, results: planned.map((p) => ({ path: p.path, version: p.version })) };
      };

      return serialised(actor.artifactId, async () => {
        for (let round = 1; round <= MAX_WRITE_ATTEMPTS; round += 1) {
          const result = await attempt();
          if (result !== RETRY) return result;
        }
        throw conflict('Documents in this batch are being written too often to commit; retry shortly', { attempts: MAX_WRITE_ATTEMPTS });
      });
    },

    async acquire(actor, path, options) {
      const target = locate(actor, path, 'doc');
      if (!target.access.write) denyWrite(target.path);
      if (typeof options.holder !== 'string' || options.holder === '') throw invalid('acquire needs a holder');
      const ttl = Math.min(Math.max(options.ttlMs && options.ttlMs > 0 ? options.ttlMs : 30_000, 1000), 600_000);
      return serialised(actor.artifactId, async () => {
        const current = await deps.docs.get(actor.artifactId, target.path);
        const lease = current?.data[LEASE_FIELD] as { holder?: string; expiresAt?: string } | undefined;
        if (lease?.expiresAt && Date.parse(lease.expiresAt) > deps.clock.now().getTime()) {
          // Renewal needs the same holder; anyone else learns when it frees up, never who holds it.
          if (lease.holder !== options.holder) return { acquired: false, expiresAt: lease.expiresAt };
        }
        const expiresAt = new Date(deps.clock.now().getTime() + ttl).toISOString();
        const merged = options.data === undefined ? {} : assertBody(options.data);
        const body: JsonObject = { ...(current ? stripLease(current.data) : {}), ...merged, [LEASE_FIELD]: { holder: options.holder, expiresAt } };
        // `next` carries the previous lease forward for ordinary writes; acquiring is the one write that
        // replaces it, so the new lease (and its expiry) must be what is stored.
        const expect = current ? current.version : null;
        const doc: StoredDoc = { ...next(actor, target.path, current, body, expect), data: body };
        // Losing the compare-and-set to another acquire is "busy", a normal outcome, not an error.
        if (!(await commit(actor, doc, expect, current === null, true))) {
          const now2 = await deps.docs.get(actor.artifactId, target.path);
          const l = now2?.data[LEASE_FIELD] as { expiresAt?: string } | undefined;
          return { acquired: false, ...(l?.expiresAt ? { expiresAt: l.expiresAt } : {}) };
        }
        return { acquired: true, version: doc.version, expiresAt, holder: options.holder };
      });
    },
  };
}
