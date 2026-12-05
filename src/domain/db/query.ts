/**
 * Queries over one collection. The grammar is Claude's: up to 10 `where` clauses, one `orderBy`, a
 * limit of 1-1000, and these operators only. Filters and ordering look at TOP-LEVEL fields.
 *
 * This is the application-layer evaluator: a store with `nativeQuery` may push the same query down,
 * and must return what this would. Documents missing the ordered field sort last; with no `orderBy`
 * the order is by document id, ascending, so every delivery path agrees.
 */

import { invalid } from '../errors.ts';
import type { Json, JsonObject } from './document.ts';

export const WHERE_OPS = ['==', '!=', '<', '<=', '>', '>=', 'in', 'not-in', 'array-contains'] as const;
export type WhereOp = (typeof WHERE_OPS)[number];

export const MAX_WHERE = 10;
export const MAX_IN_VALUES = 30;
export const MAX_LIMIT = 1000;

export interface Clause {
  readonly field: string;
  readonly op: WhereOp;
  readonly value: Json;
}

/**
 * Where the previous page stopped, as the document's full sort tuple: the ordered field's value (or
 * `missing: true` when it had none) and its id. Resuming compares every row against that tuple instead
 * of looking the document up, so a page boundary survives the cursor's document being deleted, edited
 * or no longer matching, and rows tied on the ordered value are neither repeated nor dropped.
 */
export interface Cursor {
  readonly id: string;
  /** The ordered field's value at the last row; absent for unordered queries and when `missing`. */
  readonly value?: Json | null;
  /** The last row had no value in the ordered field (it sorts after every row that does). */
  readonly missing?: true;
}

export interface Query {
  readonly where: readonly Clause[];
  readonly orderBy?: { readonly field: string; readonly dir: 'asc' | 'desc' };
  readonly limit?: number;
  readonly cursor?: Cursor;
}

export const EMPTY_QUERY: Query = { where: [] };

const isOp = (op: unknown): op is WhereOp => typeof op === 'string' && (WHERE_OPS as readonly string[]).includes(op);

export function parseQuery(raw: unknown): Query {
  if (raw === undefined || raw === null) return EMPTY_QUERY;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('A query is an object: { where, orderBy, limit, cursor }');
  const input = raw as Record<string, unknown>;
  const where: Clause[] = [];
  const clauses = input.where ?? [];
  if (!Array.isArray(clauses)) throw invalid('query.where is an array of { field, op, value }');
  if (clauses.length > MAX_WHERE) throw invalid(`A query has at most ${MAX_WHERE} where clauses; this has ${clauses.length}`);
  for (const [i, c] of clauses.entries()) {
    const clause = c as Record<string, unknown>;
    if (typeof clause?.field !== 'string' || clause.field === '') throw invalid(`where[${i}] needs a field name`);
    if (!isOp(clause.op)) throw invalid(`where[${i}] has operator ${JSON.stringify(clause.op)}; use one of ${WHERE_OPS.join(', ')}`);
    if ((clause.op === 'in' || clause.op === 'not-in') && (!Array.isArray(clause.value) || clause.value.length === 0 || clause.value.length > MAX_IN_VALUES)) {
      throw invalid(`where[${i}] "${clause.op}" needs an array of 1-${MAX_IN_VALUES} values`);
    }
    where.push({ field: clause.field, op: clause.op, value: clause.value as Json });
  }
  let orderBy: Query['orderBy'];
  if (input.orderBy !== undefined) {
    const o = input.orderBy as { field?: unknown; dir?: unknown } | string;
    const field = typeof o === 'string' ? o : o?.field;
    const dir = typeof o === 'string' ? 'asc' : (o?.dir ?? 'asc');
    if (typeof field !== 'string' || field === '') throw invalid('orderBy needs one top-level field name');
    if (dir !== 'asc' && dir !== 'desc') throw invalid('orderBy direction is "asc" or "desc"');
    orderBy = { field, dir };
  }
  let limit: number | undefined;
  if (input.limit !== undefined) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_LIMIT) {
      throw invalid(`limit is a whole number from 1 to ${MAX_LIMIT}`);
    }
    limit = input.limit;
  }
  let cursor: Cursor | undefined;
  if (input.cursor !== undefined && input.cursor !== null) {
    const c = input.cursor as { id?: unknown; value?: unknown; missing?: unknown };
    if (typeof c?.id !== 'string') throw invalid('cursor is the one a previous page returned');
    cursor = c.missing === true ? { id: c.id, missing: true } : { id: c.id, ...(c.value === undefined ? {} : { value: c.value as Json }) };
  }
  return { where, ...(orderBy ? { orderBy } : {}), ...(limit === undefined ? {} : { limit }), ...(cursor ? { cursor } : {}) };
}

/* ── evaluation ──────────────────────────────────────────────────────── */

const typeOrder = (v: unknown): number => (v === null ? 0 : typeof v === 'boolean' ? 1 : typeof v === 'number' ? 2 : typeof v === 'string' ? 3 : Array.isArray(v) ? 4 : 5);

export function compareValues(a: unknown, b: unknown): number {
  const ta = typeOrder(a);
  const tb = typeOrder(b);
  if (ta !== tb) return ta - tb;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0;
}

const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function matches(data: JsonObject, clause: Clause): boolean {
  const present = Object.hasOwn(data, clause.field);
  const value = data[clause.field];
  switch (clause.op) {
    case '==':
      return present && equal(value, clause.value);
    case '!=':
      // A document without the field is not "different from" the value: it is outside the question.
      return present && !equal(value, clause.value);
    case '<':
    case '<=':
    case '>':
    case '>=': {
      // Comparisons only apply within one type, so a string never satisfies a numeric bound.
      if (!present || typeOrder(value) !== typeOrder(clause.value)) return false;
      const c = compareValues(value, clause.value);
      return clause.op === '<' ? c < 0 : clause.op === '<=' ? c <= 0 : clause.op === '>' ? c > 0 : c >= 0;
    }
    case 'in':
      return present && (clause.value as Json[]).some((candidate) => equal(candidate, value));
    case 'not-in':
      return present && !(clause.value as Json[]).some((candidate) => equal(candidate, value));
    case 'array-contains':
      return present && Array.isArray(value) && value.some((item) => equal(item, clause.value));
  }
}

export interface Row {
  readonly id: string;
  readonly data: JsonObject;
}

/** A row's place in the order: whether it has the ordered field, that value, and its id. */
interface SortKey {
  readonly id: string;
  readonly has: boolean;
  readonly value?: unknown;
}

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The one ordering every path agrees on: rows without the field last in both directions, then by
 * type rank and value (reversed for `desc`), then id ascending in both directions. A store that
 * pushes the query down must reproduce exactly this, including for `after`.
 */
function compareKeys(order: Query['orderBy'], a: SortKey, b: SortKey): number {
  if (!order) return byId(a, b);
  if (!a.has || !b.has) return a.has === b.has ? byId(a, b) : a.has ? -1 : 1;
  const sign = order.dir === 'desc' ? -1 : 1;
  return sign * compareValues(a.value, b.value) || byId(a, b);
}

export function runQuery<T extends Row>(rows: readonly T[], query: Query): { rows: T[]; nextCursor?: Cursor } {
  const order = query.orderBy;
  const keyOf = (row: T): SortKey => (order ? { id: row.id, has: Object.hasOwn(row.data, order.field), value: row.data[order.field] } : { id: row.id, has: false });
  let out = rows.filter((row) => query.where.every((clause) => matches(row.data, clause)));
  out = [...out].sort((a, b) => compareKeys(order, keyOf(a), keyOf(b)));
  if (query.cursor) {
    const { id, value, missing } = query.cursor;
    let at: SortKey | undefined;
    if (!order) at = { id, has: false };
    else if (missing) at = { id, has: false };
    else if (value !== undefined) at = { id, has: true, value };
    else {
      // A hand-written cursor with no value: the only place it can come from is the row itself.
      const found = out.find((row) => row.id === id);
      if (!found) throw invalid('This cursor does not say where it stopped and its document is gone; start the query again');
      at = keyOf(found);
    }
    const cut = at;
    out = out.filter((row) => compareKeys(order, keyOf(row), cut) > 0);
  }
  const limit = query.limit;
  if (limit !== undefined && out.length > limit) {
    const page = out.slice(0, limit);
    const last = page[page.length - 1];
    if (!last) return { rows: page };
    const stop = keyOf(last);
    return {
      rows: page,
      nextCursor: {
        id: last.id,
        ...(order ? (stop.has ? { value: stop.value as Json } : { missing: true as const }) : {}),
      },
    };
  }
  return { rows: out };
}
