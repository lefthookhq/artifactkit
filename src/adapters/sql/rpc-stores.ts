/**
 * `GrantStore` and `DocStore` over the functions in `runtime-schema.ts`, for any home that can call a
 * named function with named, typed-by-JSON arguments: a direct Postgres connection and Supabase's
 * Data API both can, and they share this file. The caller supplies `call(fn, args)`; this module
 * knows the contract, the limits and where SQL's answer and the application's evaluator part ways.
 *
 * Query pushdown, honestly:
 *  - Where, order-by, limit and cursor run in SQL when SQL can answer them *exactly* like
 *    `domain/db/query.ts`. The property tests in tests/runtime-stores.test.ts hold it to that.
 *  - A clause is sent only if its value has no object inside it (jsonb equality ignores key order,
 *    `JSON.stringify` does not) and, for range and array-contains, is a scalar. Anything else, an
 *    ordered field that holds arrays or objects, an exotic field name, is NOT answered by SQL: the
 *    adapter returns every document that can still match and the application evaluates it. Slower on
 *    a big collection, never wrong, and capped by `maxDocsPerCollection` like any scan.
 *  - The application runs the same query again over what a store returns (it filters by per-document
 *    read rules first), so a native result is shaped for that second pass: it is in evaluator order,
 *    one row longer than the page (so a next cursor can be computed), and starts strictly after the
 *    cursor's sort tuple (value or missing, then id), the same cut the evaluator makes, so a deleted,
 *    edited or no-longer-matching cursor document changes nothing about where the next page begins.
 */

import { invalid, resourceExhausted } from '../../domain/errors.ts';
import type { StoredDoc, Json, JsonObject } from '../../domain/db/document.ts';
import { collectionSegments, docSegments, joinPath } from '../../domain/db/path.ts';
import { MAX_IN_VALUES, MAX_WHERE, WHERE_OPS, type Clause, type Query } from '../../domain/db/query.ts';
import { assertGrant, subjectKey, type Grant, type GrantSubject } from '../../domain/grant/grant.ts';
import { isLevel } from '../../domain/level/level.ts';
import type { DocStore, DocStoreCapabilities, DocWrite, GrantStore, MutationOptions } from '../../ports/index.ts';

/** Run one of the runtime functions. `args` keys are the SQL parameter names. */
export type RpcCall = <T>(fn: string, args: Record<string, unknown>) => Promise<T>;

export const DEFAULT_MAX_DOCS_PER_COLLECTION = 50_000;
/** Longer than any sane top-level field name; past it the clause is left to the evaluator. */
const MAX_FIELD_CHARS = 1024;
const MAX_BATCH_WRITES = 200;

/* ── grants ───────────────────────────────────────────────────────────── */

type GrantRow = {
  artifact_id: string;
  kind: 'principal' | 'email' | 'link';
  subject_id: string | null;
  level: string;
  created_at: string;
  created_by: string;
};

const subjectOf = (row: GrantRow): GrantSubject =>
  row.kind === 'principal'
    ? { kind: 'principal', id: row.subject_id ?? '' }
    : row.kind === 'email'
      ? { kind: 'email', email: row.subject_id ?? '' }
      : { kind: 'link' };

export function createRpcGrantStore(call: RpcCall): GrantStore {
  return {
    capabilities: { consistentListings: true },

    async put(grant) {
      assertGrant(grant);
      const s = grant.subject;
      await call('artifactkit_grant_put', {
        p_grant: {
          artifact_id: grant.artifactId,
          subject: subjectKey(s),
          kind: s.kind,
          subject_id: s.kind === 'principal' ? s.id : s.kind === 'email' ? s.email : null,
          level: grant.level,
          created_at: grant.createdAt,
          created_by: grant.createdBy,
        },
      });
    },

    async remove(artifactId, subject) {
      return (await call<boolean | null>('artifactkit_grant_remove', { p_artifact_id: artifactId, p_subject: subjectKey(subject) })) === true;
    },

    async list(artifactId) {
      const rows = (await call<GrantRow[] | null>('artifactkit_grant_list', { p_artifact_id: artifactId })) ?? [];
      const grants: Grant[] = rows.map((row) => {
        if (!isLevel(row.level)) throw new Error(`artifactkit: stored grant has unknown level "${row.level}"`);
        return { artifactId: row.artifact_id, subject: subjectOf(row), level: row.level, createdAt: row.created_at, createdBy: row.created_by };
      });
      // Same order as the memory and filesystem stores (their reference is localeCompare), so a
      // listing does not depend on which adapter produced it.
      return grants.sort((a, b) => subjectKey(a.subject).localeCompare(subjectKey(b.subject)));
    },

    async removePerson(email) {
      return Number(await call<number | null>('artifactkit_grant_remove_person', { p_email: email })) || 0;
    },

    async removeArtifact(artifactId) {
      return Number(await call<number | null>('artifactkit_grant_remove_artifact', { p_artifact_id: artifactId })) || 0;
    },
  };
}

/* ── documents ────────────────────────────────────────────────────────── */

type DocRow = { path: string; data: JsonObject; version: number | string; created_at: string; updated_at: string; updated_by: string };

const toDoc = (row: DocRow): StoredDoc => ({
  path: row.path,
  data: row.data,
  version: Number(row.version),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  updatedBy: row.updated_by,
});

/** What jsonb (and a Postgres text column) cannot hold: U+0000, and lone surrogates. */
const UNSTORABLE = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** True when a JSON value holds something jsonb cannot: U+0000 or a lone surrogate in a string or key, or a number JSON cannot carry. */
function unstorable(value: unknown): boolean {
  if (typeof value === 'string') return UNSTORABLE.test(value);
  if (typeof value === 'number') return !Number.isFinite(value);
  if (Array.isArray(value)) return value.some(unstorable);
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(([key, child]) => UNSTORABLE.test(key) || unstorable(child));
  }
  return value === undefined;
}

function assertStorable(data: JsonObject, path: string): void {
  if (unstorable(data)) {
    throw invalid('This deployment\'s document store cannot hold the character U+0000 or an unpaired surrogate in a document', { path });
  }
}

/**
 * Strings whose order SQL could get wrong. The evaluator compares UTF-16 code units; SQL ("C")
 * compares code points. They agree except where an astral character (a surrogate pair, high unit
 * 0xD800+) meets a character in U+E000..U+FFFF. A comparison against a string with neither kind
 * cannot hit that case, so only these are kept out of SQL.
 */
const UTF16_SKEW = /[\ud800-\udfff\ue000-\uffff]/;

const containsObject = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(containsObject) : value !== null && typeof value === 'object';

const isScalar = (value: unknown): boolean => value === null || ['string', 'number', 'boolean'].includes(typeof value);

/** Can SQL answer this clause exactly as the evaluator would? */
function pushable(clause: Clause): boolean {
  const { field, op, value } = clause;
  if (typeof field !== 'string' || field === '' || field.length > MAX_FIELD_CHARS || UNSTORABLE.test(field)) return false;
  if (unstorable(value)) return false;
  switch (op) {
    case '==':
    case '!=':
      return !containsObject(value);
    case 'in':
    case 'not-in':
      return Array.isArray(value) && !containsObject(value);
    case 'array-contains':
      return isScalar(value);
    default: // <, <=, >, >=: one type at a time, scalars only
      return isScalar(value) && !(typeof value === 'string' && UTF16_SKEW.test(value));
  }
}

/**
 * A containment document every matching row must satisfy (`data @> …`), so the GIN index can narrow
 * the scan: `field == scalar` contributes {field: scalar}, `array-contains scalar` {field: [scalar]}.
 * First clause per field wins; the clauses are still all evaluated, this is only a prefilter.
 */
function containment(clauses: readonly Clause[]): JsonObject | null {
  const out: JsonObject = {};
  for (const { field, op, value } of clauses) {
    if (Object.hasOwn(out, field)) continue;
    if (op === '==' && isScalar(value)) out[field] = value;
    else if (op === 'array-contains') out[field] = [value];
  }
  return Object.keys(out).length === 0 ? null : out;
}

export type RpcMutation = <T>(fn: string, args: Record<string, unknown>, options?: MutationOptions) => Promise<T>;

export interface RpcDocStoreOptions {
  /** Largest collection a fallback scan will read. Default 50,000. */
  readonly maxDocsPerCollection?: number;
}

export function createRpcDocStore(call: RpcCall, options: RpcDocStoreOptions = {}, mutate: RpcMutation = call): DocStore {
  const maxDocs = options.maxDocsPerCollection ?? DEFAULT_MAX_DOCS_PER_COLLECTION;
  const capabilities: DocStoreCapabilities = {
    nativeQuery: true,
    atomicBatch: true,
    atomicConditionalWrite: true,
    maxDocsPerCollection: maxDocs,
  };

  /** `a/b/c/d` -> parent `a/b/c`, id `d`. Also enforces the path grammar, because a store must not trust its caller. */
  const place = (path: string): { parent: string; id: string } => {
    const segments = docSegments(path);
    return { parent: joinPath(segments.slice(0, -1)), id: segments[segments.length - 1] as string };
  };

  const modeOf = (expect: number | null | undefined): { mode: 'any' | 'absent' | 'version'; expect: number | null } =>
    expect === undefined ? { mode: 'any', expect: null } : expect === null ? { mode: 'absent', expect: null } : { mode: 'version', expect };

  const putOp = (doc: StoredDoc, expectVersion: number | null | undefined) => {
    const { parent, id } = place(doc.path);
    assertStorable(doc.data, doc.path);
    return {
      op: 'put',
      ...modeOf(expectVersion),
      doc: {
        path: doc.path,
        parent,
        id,
        data: doc.data,
        version: doc.version,
        created_at: doc.createdAt,
        updated_at: doc.updatedAt,
        updated_by: doc.updatedBy,
      },
    };
  };

  const removeOp = (path: string, expectVersion: number | undefined) => {
    place(path);
    return { op: 'remove', path, ...modeOf(expectVersion) };
  };

  const checkCollection = (collectionPath: string): string => joinPath(collectionSegments(collectionPath));

  return {
    capabilities,

    async get(artifactId, path) {
      place(path);
      const row = await call<DocRow | null>('artifactkit_doc_get', { p_artifact_id: artifactId, p_path: path });
      return row ? toDoc(row) : null;
    },

    async put(artifactId, doc, opts) {
      return (await mutate<boolean>('artifactkit_doc_apply', { p_artifact_id: artifactId, p_op: putOp(doc, opts?.expectVersion) }, opts)) === true;
    },

    async remove(artifactId, path, opts) {
      return (await mutate<boolean>('artifactkit_doc_apply', { p_artifact_id: artifactId, p_op: removeOp(path, opts?.expectVersion) }, opts)) === true;
    },

    async list(artifactId, collectionPath) {
      const rows = await call<DocRow[] | null>('artifactkit_doc_list', { p_artifact_id: artifactId, p_collection: checkCollection(collectionPath) });
      return (rows ?? []).map(toDoc);
    },

    async countIn(artifactId, collectionPath) {
      return Number(await call<number | null>('artifactkit_doc_count', { p_artifact_id: artifactId, p_collection: checkCollection(collectionPath) })) || 0;
    },

    async query(artifactId, collectionPath, query: Query) {
      const collection = checkCollection(collectionPath);
      if (query.where.length > MAX_WHERE) throw invalid(`A query has at most ${MAX_WHERE} where clauses`);
      const sendable: Clause[] = [];
      let exact = true;
      for (const clause of query.where) {
        if (!(WHERE_OPS as readonly string[]).includes(clause.op)) throw invalid(`Unknown where operator ${JSON.stringify(clause.op)}`);
        if ((clause.op === 'in' || clause.op === 'not-in') && Array.isArray(clause.value) && clause.value.length > MAX_IN_VALUES) {
          throw invalid(`"${clause.op}" takes at most ${MAX_IN_VALUES} values`);
        }
        if (pushable(clause)) sendable.push(clause);
        else exact = false;
      }
      const order = query.orderBy;
      if (order && (typeof order.field !== 'string' || order.field === '' || order.field.length > MAX_FIELD_CHARS || UNSTORABLE.test(order.field))) exact = false;
      if (order && order.dir !== 'asc' && order.dir !== 'desc') throw invalid('orderBy direction is "asc" or "desc"');
      const cursor = query.cursor;
      if (cursor && (typeof cursor.id !== 'string' || (cursor.value !== undefined && !(isScalar(cursor.value) && !unstorable(cursor.value) && !(typeof cursor.value === 'string' && UTF16_SKEW.test(cursor.value)))))) exact = false;
      // An ordered query whose cursor names neither a value nor `missing` can only be placed by finding
      // its document, which is the evaluator's job (it may even refuse): hand it everything.
      if (cursor && order && cursor.value === undefined && cursor.missing !== true) exact = false;

      const where = sendable.map(({ field, op, value }) => ({ field, op, value }));
      const scan = async (args: Record<string, unknown>, cap: number) => {
        const result = await call<{ docs: DocRow[]; complex: boolean }>('artifactkit_doc_query', {
          p_artifact_id: artifactId,
          p_collection: collection,
          p_where: where,
          p_contain: containment(sendable),
          p_limit: cap,
          ...args,
        });
        return result;
      };
      const tooMany = (): never => {
        throw resourceExhausted(
          `This collection has more than ${maxDocs} documents that can match, which this deployment's store will not scan; narrow the path or aggregate documents`,
          { limit: maxDocs },
        );
      };

      if (exact) {
        const limit = query.limit;
        const cap = limit === undefined ? maxDocs + 1 : limit + (cursor ? 2 : 1);
        const result = await scan(
          {
            p_order_field: order?.field ?? null,
            p_order_dir: order?.dir ?? 'asc',
            p_cursor: cursor ? { id: cursor.id, ...(cursor.missing === true ? { missing: true } : cursor.value === undefined ? {} : { value: cursor.value }) } : null,
          },
          cap,
        );
        if (!result.complex) {
          if (limit === undefined && result.docs.length > maxDocs) tooMany();
          return result.docs.map(toDoc);
        }
      }

      // SQL cannot answer exactly (see the header): hand back everything that can still match, and the
      // application's evaluator orders, pages and cuts it.
      const wide = await scan({}, maxDocs + 1);
      if (wide.docs.length > maxDocs) tooMany();
      return wide.docs.map(toDoc);
    },

    async batch(artifactId, writes: readonly DocWrite[], opts) {
      if (writes.length > MAX_BATCH_WRITES) throw invalid(`A native batch has at most ${MAX_BATCH_WRITES} writes`, { limit: MAX_BATCH_WRITES });
      const ops = writes.map((w) => (w.op === 'put' ? putOp(w.doc, w.expectVersion) : removeOp(w.path, w.expectVersion)));
      const result = await mutate<{ ok: boolean }>('artifactkit_doc_batch', { p_artifact_id: artifactId, p_ops: ops }, opts);
      return result.ok === true;
    },

    async count(artifactId) {
      return Number(await call<number | null>('artifactkit_doc_count', { p_artifact_id: artifactId })) || 0;
    },

    async removeArtifact(artifactId) {
      return Number(await call<number | null>('artifactkit_doc_remove_artifact', { p_artifact_id: artifactId })) || 0;
    },
  };
}
