/** The REST face of suggestions: absent until turned on, and answering with what the caller may know. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiHandler, writeOpFor } from '../src/http/api.ts';
import { bearerAuth } from '../src/mcp/auth.ts';
import { buildDocument } from '../src/http/openapi.ts';
import { DOC, EDIT, anchorOf, suggestionWorld } from './suggestion-harness.ts';

const auth = bearerAuth({ o: 'alex', g: 'guest-1', c: 'guest-3', d: 'staff-2' });
async function api(options: Parameters<typeof suggestionWorld>[0] = {}) {
  const w = await suggestionWorld(options);
  const handler = createApiHandler({ deps: w.deps, auth, baseUrl: 'https://kit.example.com' });
  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const response = await handler(new Request(`https://kit.example.com/api/artifacts/${w.id}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { ...w, handler, call };
}

test('propose, preview, accept over HTTP, with the status code each refusal should have', async () => {
  const { call } = await api();
  const made = await call('g', 'POST', '/suggestions', { body: 'Why', baseVersion: 1, edits: [EDIT] });
  assert.equal(made.status, 201);
  assert.deepEqual([made.body.status, 'thread' in made.body], ['pending', false]);
  const at = `/suggestions/${made.body.id}`;
  assert.equal((await call('g', 'GET', at)).body.status, 'pending');
  const preview = await call('o', 'GET', `${at}?against=current`);
  assert.deepEqual([preview.body.applies, preview.body.currentVersion, preview.body.hunks[0].added], [true, 1, 'twelve']);
  assert.equal((await call('o', 'GET', `${at}?against=3`)).status, 400);
  assert.equal((await call('g', 'POST', `${at}/accept`, { expectedVersion: 1 })).status, 403);
  assert.equal((await call('o', 'POST', `${at}/accept`, {})).status, 400);
  const moved = await call('o', 'POST', `${at}/accept`, { expectedVersion: 7 });
  assert.deepEqual([moved.status, moved.body.currentVersion], [409, 1]);
  const done = await call('d', 'POST', `${at}/accept`, { expectedVersion: 1 });
  assert.deepEqual([done.status, done.body.status, done.body.version], [200, 'accepted', 2]);
  assert.equal((await call('o', 'POST', `${at}/reject`, {})).status, 409);
});

test('a block: read its words, then say what they should be', async () => {
  const { call } = await api();
  const anchorId = anchorOf(DOC, 'price');
  const block = await call('g', 'GET', `/suggestions/block?version=1&anchorId=${encodeURIComponent(anchorId)}`);
  assert.equal(block.body.text, 'The price is ten dollars & tax.');
  const made = await call('g', 'POST', '/suggestions', { body: 'Why', baseVersion: 1, replace: { anchorId, text: 'The price is <b>six</b> dollars & tax.' } });
  assert.equal(made.status, 201);
  const preview = await call('o', 'GET', `/suggestions/${made.body.id}?against=current`);
  assert.equal(preview.body.hunks[0].added, '&lt;b&gt;six&lt;/b&gt;');
  assert.equal((await call('g', 'POST', '/suggestions', { body: 'x', baseVersion: 1, replace: { anchorId } })).status, 400);
  assert.equal((await call('g', 'POST', `/suggestions/${made.body.id}/withdraw`)).body.status, 'withdrawn');
  assert.equal((await call('c', 'POST', '/suggestions', { body: 'x', baseVersion: 1, edits: [EDIT] })).status, 403);
});

test('SECURITY: the write gate covers accept as an update, and proposing with the other comment writes', async () => {
  let closed = false;
  const { call } = await api({ extra: { gateComments: true, writeGate: { check: () => (closed ? { open: false, message: 'Paused' } : { open: true }) } } });
  const { body } = await call('g', 'POST', '/suggestions', { body: 'Why', baseVersion: 1, edits: [EDIT] });
  closed = true;
  for (const [path, input] of [['/suggestions', { body: 'b', baseVersion: 1, edits: [EDIT] }], [`/suggestions/${body.id}/accept`, { expectedVersion: 1 }], [`/suggestions/${body.id}/reject`, {}], [`/suggestions/${body.id}/withdraw`, {}]] as const) {
    assert.equal((await call('o', 'POST', path, input)).status, 503, path);
  }
  assert.equal(writeOpFor('POST', '/api/artifacts/a/suggestions/s/accept'), 'update');
});

test('off: no route, no document entry, and the paths are the 404 they always were', async () => {
  const { call, handler } = await api({ suggestions: null });
  assert.equal(handler.routes.some((route) => route.path.includes('suggestion')), false);
  assert.equal((await call('o', 'POST', '/suggestions', { body: 'x' })).status, 404);
  assert.equal(JSON.stringify(buildDocument('https://x.example.com', { suggestions: false })).toLowerCase().includes('suggest'), false);
  const on = await api();
  const doc = await (await on.handler(new Request('https://kit.example.com/openapi.json'))).json() as { paths: Record<string, Record<string, unknown>> };
  for (const route of on.handler.routes) if (route.path.includes('suggestion')) assert.ok(doc.paths[route.path]?.[route.method.toLowerCase()], route.path);
});
