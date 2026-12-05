/**
 * The pure half of `db`: path grammar, document merge, queries and access rules. These are the rules a
 * page written for Claude's runtime relies on, so each test names the behaviour, not the function.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { collectionSegments, docSegments, parseSegments } from '../src/domain/db/path.ts';
import { assertBody, mergeBody, type JsonObject } from '../src/domain/db/document.ts';
import { parseQuery, runQuery } from '../src/domain/db/query.ts';
import { accessFor, canWriteShared, resolveMe, validateRules } from '../src/domain/db/rules.ts';

describe('db paths', () => {
  it('an even segment count is a document, odd is a collection, and the refusal says which', () => {
    assert.deepEqual(docSegments('tasks/t1'), ['tasks', 't1']);
    assert.deepEqual(collectionSegments('boards/b1/columns'), ['boards', 'b1', 'columns']);
    assert.throws(() => docSegments('tasks'), /names a collection/);
    assert.throws(() => collectionSegments('tasks/t1'), /names a document/);
  });

  it('applies the segment grammar and the size limits', () => {
    assert.throws(() => parseSegments('a//b'), /empty segment/);
    assert.throws(() => parseSegments('a/..'), /"\.\."/);
    assert.throws(() => parseSegments('a/b c'), /letters, digits/);
    assert.throws(() => parseSegments(Array.from({ length: 17 }, () => 'a').join('/')), /at most 16 segments/);
    assert.throws(() => parseSegments(`a/${'x'.repeat(201)}`), /200 bytes/);
    assert.doesNotThrow(() => parseSegments('a.b/c~d:e@f+g_h-i'));
  });
});

describe('db documents', () => {
  it('bodies are objects within the limits', () => {
    assert.throws(() => assertBody([1]), /JSON object/);
    assert.throws(() => assertBody('x'), /JSON object/);
    assert.throws(() => assertBody({ big: 'x'.repeat(256 * 1024 + 1) }), /256 KiB/);
    let deep: JsonObject = {};
    for (let i = 0; i < 40; i++) deep = { d: deep };
    assert.throws(() => assertBody(deep), /32 levels/);
  });

  it('update merges nested objects, replaces arrays and scalars, and __delete__ removes a field', () => {
    const merged = mergeBody({ a: { x: 1, y: 2 }, list: [1, 2], keep: 'k', gone: 1 }, { a: { y: 9 }, list: [3], gone: { __delete__: true } });
    assert.deepEqual(merged, { a: { x: 1, y: 9 }, list: [3], keep: 'k' });
  });

  it('set refuses __delete__ because it replaces the whole document', () => {
    assert.throws(() => assertBody({ a: { __delete__: true } }), /only means something inside update/);
    assert.doesNotThrow(() => assertBody({ a: { __delete__: true } }, { allowDeleteMarker: true }));
  });
});

describe('db queries', () => {
  const rows = [
    { id: 'a', data: { n: 3, tag: ['x', 'y'], s: 'b' } as JsonObject },
    { id: 'b', data: { n: 1, tag: ['y'], s: 'a' } as JsonObject },
    { id: 'c', data: { n: 2 } as JsonObject },
    { id: 'd', data: { s: 'c' } as JsonObject },
  ];
  const ids = (q: unknown) => runQuery(rows, parseQuery(q)).rows.map((r) => r.id);

  it('orders by id with no orderBy, and puts documents missing the field last in both directions', () => {
    assert.deepEqual(ids({}), ['a', 'b', 'c', 'd']);
    assert.deepEqual(ids({ orderBy: { field: 'n' } }), ['b', 'c', 'a', 'd']);
    assert.deepEqual(ids({ orderBy: { field: 'n', dir: 'desc' } }), ['a', 'c', 'b', 'd']);
  });

  it('evaluates every operator', () => {
    assert.deepEqual(ids({ where: [{ field: 'n', op: '==', value: 2 }] }), ['c']);
    assert.deepEqual(ids({ where: [{ field: 'n', op: '!=', value: 2 }] }), ['a', 'b'], 'a document without the field is outside != ');
    assert.deepEqual(ids({ where: [{ field: 'n', op: '>=', value: 2 }] }), ['a', 'c']);
    assert.deepEqual(ids({ where: [{ field: 'n', op: '<', value: 2 }] }), ['b']);
    assert.deepEqual(ids({ where: [{ field: 'n', op: 'in', value: [1, 3] }] }), ['a', 'b']);
    assert.deepEqual(ids({ where: [{ field: 'n', op: 'not-in', value: [1, 3] }] }), ['c']);
    assert.deepEqual(ids({ where: [{ field: 'tag', op: 'array-contains', value: 'y' }] }), ['a', 'b']);
    assert.deepEqual(ids({ where: [{ field: 's', op: '>', value: 5 }] }), [], 'comparisons never cross types');
  });

  it('limits and pages with a cursor', () => {
    const first = runQuery(rows, parseQuery({ orderBy: { field: 'n' }, limit: 2 }));
    assert.deepEqual(first.rows.map((r) => r.id), ['b', 'c']);
    const second = runQuery(rows, parseQuery({ orderBy: { field: 'n' }, limit: 2, cursor: first.nextCursor }));
    assert.deepEqual(second.rows.map((r) => r.id), ['a', 'd']);
  });

  it('resumes after a deleted cursor document without repeating or skipping rows tied on the ordered value', () => {
    // n: a=1 b=2 c=2 d=2 e=3, page of 2 stops at b; then b is deleted
    const all = ([['a', 1], ['b', 2], ['c', 2], ['d', 2], ['e', 3]] as const).map(([id, n]) => ({ id: id as string, data: { n } }));
    const q = parseQuery({ orderBy: { field: 'n' }, limit: 2 });
    const first = runQuery(all, q);
    assert.deepEqual(first.rows.map((r) => r.id), ['a', 'b']);
    const rest = all.filter((r) => r.id !== 'b');
    const second = runQuery(rest, { ...q, cursor: first.nextCursor! });
    assert.deepEqual(second.rows.map((r) => r.id), ['c', 'd'], 'c and d are tied with the deleted b and still come next');
    assert.deepEqual(runQuery(rest, { ...q, cursor: second.nextCursor! }).rows.map((r) => r.id), ['e']);
  });

  it('an unordered query resumes by id when the cursor document is gone or stopped matching', () => {
    const all = ['a', 'b', 'c', 'd'].map((id) => ({ id, data: { ok: true } }));
    const first = runQuery(all, parseQuery({ limit: 2 }));
    assert.deepEqual(first.rows.map((r) => r.id), ['a', 'b']);
    // b is deleted: the next page must start at c, not back at a
    assert.deepEqual(runQuery(all.filter((r) => r.id !== 'b'), parseQuery({ limit: 2, cursor: first.nextCursor })).rows.map((r) => r.id), ['c', 'd']);
    // b stops matching the filter: same
    const filtered = all.map((r) => (r.id === 'b' ? { id: 'b', data: { ok: false } } : r));
    assert.deepEqual(runQuery(filtered, parseQuery({ where: [{ field: 'ok', op: '==', value: true }], limit: 2, cursor: first.nextCursor })).rows.map((r) => r.id), ['c', 'd']);
  });

  it('a row whose ordered value is null is not confused with one that has no value at all', () => {
    const all = [
      { id: 'a', data: { n: 1 } },
      { id: 'b', data: { n: null } },
      { id: 'c', data: {} },
      { id: 'd', data: { n: null } },
      { id: 'e', data: {} },
    ];
    for (const dir of ['asc', 'desc'] as const) {
      const q = parseQuery({ orderBy: { field: 'n', dir }, limit: 1 });
      const seen: string[] = [];
      let cursor = undefined as ReturnType<typeof runQuery>['nextCursor'];
      for (let i = 0; i < 10; i++) {
        const page = runQuery(all, { ...q, ...(cursor ? { cursor } : {}) });
        seen.push(...page.rows.map((r) => r.id));
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      assert.deepEqual(seen, runQuery(all, parseQuery({ orderBy: { field: 'n', dir } })).rows.map((r) => r.id), `every row exactly once, in order (${dir})`);
      assert.equal(new Set(seen).size, 5);
    }
  });

  it('a cursor whose document moved still resumes at the tuple it recorded', () => {
    const all = ([['a', 1], ['b', 2], ['c', 3], ['d', 4]] as const).map(([id, n]) => ({ id: id as string, data: { n } }));
    const first = runQuery(all, parseQuery({ orderBy: { field: 'n' }, limit: 2 }));
    assert.deepEqual(first.rows.map((r) => r.id), ['a', 'b']);
    // b is edited up to 9 after the page was served: nothing already shown is repeated before it, nothing after is skipped
    const moved = all.map((r) => (r.id === 'b' ? { id: 'b', data: { n: 9 } } : r));
    assert.deepEqual(runQuery(moved, parseQuery({ orderBy: { field: 'n' }, limit: 5, cursor: first.nextCursor })).rows.map((r) => r.id), ['c', 'd', 'b']);
  });

  it('refuses what the contract refuses', () => {
    assert.throws(() => parseQuery({ where: Array.from({ length: 11 }, () => ({ field: 'n', op: '==', value: 1 })) }), /at most 10/);
    assert.throws(() => parseQuery({ where: [{ field: 'n', op: 'contains', value: 1 }] }), /use one of/);
    assert.throws(() => parseQuery({ where: [{ field: 'n', op: 'in', value: Array.from({ length: 31 }, (_, i) => i) }] }), /1-30 values/);
    assert.throws(() => parseQuery({ limit: 1001 }), /1 to 1000/);
    assert.throws(() => parseQuery({ limit: 0 }), /1 to 1000/);
  });
});

describe('db access rules', () => {
  const sean = (level: 'view' | 'interact' | 'admin' | 'owner', id: string | null = 'u_sean') => ({ id, level });

  it('defaults: signed-in viewers read, interact and up write, view never writes, no id means no data', () => {
    assert.deepEqual(accessFor([], ['roles', 'r1'], sean('view')), { read: true, write: false });
    assert.deepEqual(accessFor([], ['roles', 'r1'], sean('interact')), { read: true, write: true });
    assert.deepEqual(accessFor([], ['roles', 'r1'], sean('view', null)), { read: false, write: false });
  });

  it('data/users/<id> is private to that viewer, even from the owner', () => {
    assert.deepEqual(accessFor([], ['data', 'users', 'u_alice', 'profile'], sean('owner', 'u_sean')), { read: false, write: false });
    assert.deepEqual(accessFor([], ['data', 'users', 'u_sean', 'profile'], sean('interact', 'u_sean')), { read: true, write: true });
    assert.deepEqual(accessFor([], ['data', 'users', 'u_sean', 'profile'], sean('view', 'u_sean')), { read: true, write: false });
  });

  it('a rule applies below its path; a deeper rule overrides; unset levels inherit', () => {
    const rules = validateRules([
      { path: '', read: 'interact', write: 'admin' },
      { path: 'public', read: 'view' },
    ]);
    assert.deepEqual(accessFor(rules, ['notes', 'n1'], sean('view')), { read: false, write: false });
    assert.deepEqual(accessFor(rules, ['notes', 'n1'], sean('interact')), { read: true, write: false });
    assert.deepEqual(accessFor(rules, ['notes', 'n1'], sean('admin')), { read: true, write: true });
    // public overrides read only, so write is inherited from the root (admin) and clamped to its own floor.
    assert.deepEqual(accessFor(rules, ['public', 'p1'], sean('view')), { read: true, write: false });
    assert.deepEqual(accessFor(rules, ['public', 'p1'], sean('admin')), { read: true, write: true });
  });

  it('view only ever widens reads: a rule that says write "view" still leaves viewers read-only', () => {
    const rules = validateRules([{ path: 'open', read: 'view', write: 'view' }]);
    assert.deepEqual(accessFor(rules, ['open', 'o1'], sean('view')), { read: true, write: false });
    assert.deepEqual(accessFor(rules, ['open', 'o1'], sean('interact')), { read: true, write: true });
  });

  it('the owner meets every level, but {self} privacy still applies to them', () => {
    const rules = validateRules([{ path: '', write: 'admin' }]);
    assert.deepEqual(accessFor(rules, ['x', 'y'], sean('owner')), { read: true, write: true });
    assert.deepEqual(accessFor(rules, ['data', 'users', 'someone-else', 'p'], sean('owner')), { read: false, write: false });
  });

  it('locking the root also locks each viewer\'s own subtree unless a {self} rule reopens it', () => {
    const locked = validateRules([{ path: '', write: 'admin' }]);
    assert.equal(accessFor(locked, ['data', 'users', 'u_sean', 'p'], sean('interact')).write, false);
    const reopened = validateRules([{ path: '', write: 'admin' }, { path: 'data/users/{self}', write: 'interact' }]);
    assert.equal(accessFor(reopened, ['data', 'users', 'u_sean', 'p'], sean('interact')).write, true);
  });

  it('{self} works under any prefix: everyone reads votes, each viewer writes their own, a prefix rule opens siblings', () => {
    const rules = validateRules([
      { path: 'votes', read: 'view', write: 'owner' },
      { path: 'votes/{self}', write: 'interact' },
    ]);
    assert.deepEqual(accessFor(rules, ['votes', 'u_sean', 'v'], sean('interact', 'u_sean')), { read: true, write: true });
    assert.deepEqual(accessFor(rules, ['votes', 'u_alice', 'v'], sean('interact', 'u_sean')), { read: true, write: false });
    assert.deepEqual(accessFor(rules, ['votes', 'u_alice', 'v'], sean('owner', 'u_sean')), { read: true, write: true });
  });

  it('resolves me to the caller under a {self} prefix', () => {
    assert.deepEqual(resolveMe([], ['data', 'users', 'me', 'profile'], 'u_sean'), ['data', 'users', 'u_sean', 'profile']);
    assert.deepEqual(resolveMe([], ['notes', 'me'], 'u_sean'), ['notes', 'me']);
  });

  it('can("data.write") follows the root rule', () => {
    assert.equal(canWriteShared([], sean('interact')), true);
    assert.equal(canWriteShared([], sean('view')), false);
    assert.equal(canWriteShared(validateRules([{ path: '', write: 'admin' }]), sean('interact')), false);
    assert.equal(canWriteShared([], sean('owner', null)), false);
  });
});
