import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiHandler, writeOpFor } from '../src/http/api.ts';
import { createArtifactTools } from '../src/mcp/tools.ts';
import { anonymousAuth, bearerAuth } from '../src/mcp/auth.ts';
import { createMemoryTicketLedger } from '../src/adapters/memory/tickets.ts';
import { assertWritesOpen, DEFAULT_PAUSED_MESSAGE, type WriteGate, type WriteGateContext, type WriteGateState } from '../src/application/write-gate.ts';
import { publishArtifact, listArtifacts, getArtifact } from '../src/application/artifacts.ts';
import { DomainError, unavailable } from '../src/domain/errors.ts';
import { errorResponse } from '../src/http/json.ts';
import type { UploadTicketLedger } from '../src/ports/index.ts';
import { memoryHarness, PAGE } from './helpers.ts';

const BASE = 'https://kit.test';

/** A gate a test can flip, that remembers what it was asked. */
function switchable(initial: WriteGateState = { open: true }) {
  const calls: WriteGateContext[] = [];
  let state = initial;
  const gate: WriteGate = { check: (context) => (calls.push(context), state) };
  return { gate, calls, set: (next: WriteGateState) => void (state = next) };
}
const PAUSED: WriteGateState = { open: false, message: 'Paused for maintenance.', retryAfterSeconds: 120 };

async function setup(options: { gateComments?: boolean; gate?: WriteGate; ledger?: UploadTicketLedger } = {}) {
  const h = await memoryHarness();
  const sw = switchable(PAUSED);
  const ledger = options.ledger ?? createMemoryTicketLedger();
  const deps = {
    ...h.deps,
    writeGate: options.gate ?? sw.gate,
    ...(options.gateComments ? { gateComments: true } : {}),
    caps: { ...h.deps.caps, tickets: ledger },
  };
  const auth = bearerAuth({ tok_alex: 'alex', tok_other: 'other' });
  const api = createApiHandler({ deps, auth, baseUrl: BASE });
  const tools = createArtifactTools(deps, { auth, baseUrl: BASE, restore: true, resolveComments: true, agentComments: true });
  const as = (token: string) => ({ authorization: `Bearer ${token}` });
  const rest = (method: string, path: string, body?: unknown, token = 'tok_alex') =>
    api(new Request(`${BASE}${path}`, {
      method,
      headers: { ...(token ? as(token) : {}), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  const call = async (name: string, args: Record<string, unknown> = {}, token = 'tok_alex') => {
    const r = await tools.call(name, args, as(token));
    return { isError: r.isError === true, body: JSON.parse(r.content[0]!.text) as Record<string, any> };
  };
  return { ...h, deps, sw, ledger, api, tools, rest, call };
}

const MUTATING_TOOLS = [
  'artifact_publish', 'artifact_update', 'artifact_upload_url', 'artifact_share', 'artifact_unshare', 'artifact_delete',
  'artifact_restore', 'artifact_state_set', 'webhook_subscribe', 'webhook_delete',
] as const;

test('the error: unavailable maps to HTTP 503 with Retry-After (default 30, or the gate\'s own value)', async () => {
  const plain = errorResponse(unavailable('Paused'));
  assert.equal(plain.status, 503);
  assert.equal(plain.headers.get('retry-after'), '30');
  assert.deepEqual(await plain.json(), { error: 'unavailable', message: 'Paused' });

  assert.equal(errorResponse(unavailable('Paused', { retryAfterSeconds: 90 })).headers.get('retry-after'), '90');
  assert.equal(errorResponse(unavailable('Paused', { retryAfterSeconds: 1.2 })).headers.get('retry-after'), '2');
  for (const junk of [-5, Number.NaN, Number.POSITIVE_INFINITY, '10', null]) {
    assert.equal(errorResponse(unavailable('Paused', { retryAfterSeconds: junk })).headers.get('retry-after'), '30', String(junk));
  }
  // Other errors never grow a Retry-After.
  assert.equal(errorResponse(new DomainError('conflict', 'x')).headers.get('retry-after'), null);
});

test('no gate: nothing is checked and behaviour is unchanged', async () => {
  const h = await memoryHarness();
  assert.equal(h.deps.writeGate, undefined);
  await assertWritesOpen(h.deps, 'publish'); // resolves, no throw
  const auth = bearerAuth({ tok_alex: 'alex' });
  const tools = createArtifactTools(h.deps, { auth });
  const r = await tools.call('artifact_publish', { title: 'T', html: PAGE }, { authorization: 'Bearer tok_alex' });
  assert.equal(r.isError, undefined);
});

test('a closed gate blocks every mutating MCP tool, with the MCP error JSON and the retry hint', async () => {
  const { call, sw } = await setup();
  for (const name of MUTATING_TOOLS) {
    const { isError, body } = await call(name, {});
    assert.equal(isError, true, name);
    assert.equal(body.error, 'unavailable', name);
    assert.equal(body.message, 'Paused for maintenance.', name);
    assert.equal(body.retryAfterSeconds, 120, name);
  }
  // The gate saw the right operation and caller for each.
  assert.deepEqual(sw.calls.map((c) => c.op), [
    'publish', 'update', 'upload_mint', 'share', 'unshare', 'delete', 'restore', 'state_write', 'webhook_write', 'webhook_write',
  ]);
  assert.ok(sw.calls.every((c) => c.principal === 'alex'));
});

test('a blocked write changes nothing, and works the moment the gate opens (evaluated per call)', async () => {
  const { call, sw, deps } = await setup();
  assert.equal((await call('artifact_publish', { title: 'T', html: PAGE })).body.error, 'unavailable');
  assert.deepEqual(await listArtifacts(deps, 'alex'), []);
  sw.set({ open: true });
  const ok = await call('artifact_publish', { title: 'T', html: PAGE });
  assert.equal(ok.isError, false);
  assert.equal((await listArtifacts(deps, 'alex')).length, 1);
  sw.set(PAUSED);
  assert.equal((await call('artifact_update', { id: ok.body.id, expectedVersion: 1, html: PAGE })).body.error, 'unavailable');
  assert.equal((await getArtifact(deps, ok.body.id)).meta.version, 1);
});

test('reads are never gated', async () => {
  const { call, sw, deps } = await setup();
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  sw.calls.length = 0;
  const reads: [string, Record<string, unknown>][] = [
    ['artifact_get', { id: meta.id }],
    ['artifact_list', {}],
    ['artifact_search', { query: 'Hello' }],
    ['artifact_state_get', { id: meta.id, key: 'k' }],
    ['artifact_state_list', { id: meta.id }],
    ['artifact_comments', { id: meta.id }],
    ['artifact_events', { id: meta.id }],
    ['webhook_list', {}],
    ['artifact_data', { id: meta.id, action: 'get', path: 'a/b' }],
    ['artifact_data', { id: meta.id, action: 'list', collection: 'a' }],
    ['artifact_data', { id: meta.id, action: 'query', collection: 'a' }],
  ];
  for (const [name, args] of reads) {
    const { body } = await call(name, args);
    assert.notEqual(body.error, 'unavailable', `${name} ${JSON.stringify(args)}`);
  }
  assert.deepEqual(sw.calls, [], 'the gate was never consulted for a read');
});

test('artifact_data: every write action is gated, reads are not', async () => {
  const { call, sw } = await setup();
  for (const action of ['set', 'update', 'str_replace', 'delete', 'batch']) {
    const { body } = await call('artifact_data', { id: 'art_aaaaaaaaaaaaaaaa', action });
    assert.equal(body.error, 'unavailable', action);
  }
  assert.ok(sw.calls.every((c) => c.op === 'data_write'));
  assert.equal(sw.calls.length, 5);
});

test('comments are gated only when the host opts in with gateComments', async () => {
  const off = await setup();
  for (const name of ['artifact_comment_reply', 'artifact_comment_add', 'artifact_comment_resolve']) {
    const { body } = await off.call(name, {});
    assert.notEqual(body.error, 'unavailable', `${name} is open by default`);
  }
  assert.deepEqual(off.sw.calls, []);

  const on = await setup({ gateComments: true });
  for (const name of ['artifact_comment_reply', 'artifact_comment_add', 'artifact_comment_resolve']) {
    const { body } = await on.call(name, {});
    assert.equal(body.error, 'unavailable', name);
  }
  assert.ok(on.sw.calls.every((c) => c.op === 'comment_write'));
  // Reading comments stays open even then.
  const { meta } = await publishArtifact(on.deps, { title: 'T', html: PAGE, owner: 'alex' });
  assert.notEqual((await on.call('artifact_comments', { id: meta.id })).body.error, 'unavailable');
});

test('order: authentication first. An unauthenticated caller is refused as before and learns nothing about the pause', async () => {
  const { tools, rest, sw } = await setup();
  for (const name of MUTATING_TOOLS) {
    const r = await tools.call(name, {}, {}); // no credential
    const body = JSON.parse(r.content[0]!.text);
    assert.equal(body.error, 'forbidden', name);
    assert.doesNotMatch(r.content[0]!.text, /paus|maintenance|retry/i, name);
  }
  const wrongToken = await tools.call('artifact_publish', { title: 'T', html: PAGE }, { authorization: 'Bearer nope' });
  assert.equal(JSON.parse(wrongToken.content[0]!.text).error, 'forbidden');

  for (const [method, path, body] of [
    ['POST', '/api/artifacts', { title: 'T', html: PAGE }],
    ['PATCH', '/api/artifacts/art_aaaaaaaaaaaaaaaa', {}],
    ['DELETE', '/api/artifacts/art_aaaaaaaaaaaaaaaa'],
    ['POST', '/api/uploads', {}],
  ] as const) {
    const r = await rest(method, path, body, '');
    assert.equal(r.status, 401, `${method} ${path}`);
    assert.equal(r.headers.get('retry-after'), null);
    assert.doesNotMatch(await r.text(), /paus|maintenance/i);
  }
  assert.deepEqual(sw.calls, [], 'the gate is not consulted before the caller is known');
});

test('order after authentication: the gate runs before validation and before the store is touched', async () => {
  const { call } = await setup();
  // Missing artifact and missing arguments would be not_found / invalid; the pause answers first.
  assert.equal((await call('artifact_delete', { id: 'art_doesnotexist0000' })).body.error, 'unavailable');
  assert.equal((await call('artifact_publish', {})).body.error, 'unavailable');
});

test('the REST handler gates every mutating route and no read', async () => {
  const { rest, sw, deps } = await setup();
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  const id = meta.id;
  const mutating: [string, string, string][] = [
    ['POST', '/api/artifacts', 'publish'],
    ['POST', '/api/uploads', 'upload_mint'],
    ['PATCH', `/api/artifacts/${id}`, 'update'],
    ['DELETE', `/api/artifacts/${id}`, 'delete'],
    ['POST', `/api/artifacts/${id}/share`, 'share'],
    ['DELETE', `/api/artifacts/${id}/share`, 'unshare'],
    ['PUT', `/api/artifacts/${id}/state/k`, 'state_write'],
    ['DELETE', `/api/artifacts/${id}/state/k`, 'state_write'],
    ['PUT', `/api/artifacts/${id}/access`, 'access_write'],
    ['POST', `/api/artifacts/${id}/access/codes`, 'access_write'],
    ['POST', `/api/artifacts/${id}/access/requests/approve`, 'access_write'],
    ['POST', `/api/artifacts/${id}/access/requests/deny`, 'access_write'],
    ['POST', `/api/artifacts/${id}/invites`, 'invite'],
    ['POST', '/api/webhooks', 'webhook_write'],
    ['POST', '/api/webhooks/drain', 'webhook_write'],
    ['POST', '/api/webhooks/w1/rotate', 'webhook_write'],
    ['DELETE', '/api/webhooks/w1', 'webhook_write'],
  ];
  for (const [method, path, op] of mutating) {
    sw.calls.length = 0;
    const r = await rest(method, path, {});
    assert.equal(r.status, 503, `${method} ${path}`);
    assert.equal(r.headers.get('retry-after'), '120', `${method} ${path}`);
    assert.deepEqual(await r.json(), { error: 'unavailable', message: 'Paused for maintenance.', retryAfterSeconds: 120 }, `${method} ${path}`);
    assert.deepEqual(sw.calls, [{ op, principal: 'alex' }], `${method} ${path}`);
  }
  assert.equal(deps.writeGate, sw.gate);

  sw.calls.length = 0;
  for (const path of ['/api/contract', '/api/artifacts', `/api/artifacts/${id}`, `/api/artifacts/${id}/state`, `/api/artifacts/search?q=Hello`, '/api/webhooks']) {
    const r = await rest('GET', path);
    assert.notEqual(r.status, 503, path);
  }
  // An unknown path stays a 404, never "paused".
  assert.equal((await rest('POST', '/api/nowhere', {})).status, 404);
  assert.deepEqual(sw.calls, []);
});

test('REST comment routes are gated only with gateComments', async () => {
  const off = await setup();
  const { meta } = await publishArtifact(off.deps, { title: 'T', html: PAGE, owner: 'alex' });
  for (const [method, path] of [['POST', `/api/artifacts/${meta.id}/comments`], ['POST', '/api/comments/c1/replies'], ['PATCH', '/api/comments/c1']] as const) {
    assert.notEqual((await off.rest(method, path, {})).status, 503, `${method} ${path} open by default`);
  }
  assert.deepEqual(off.sw.calls, []);

  const on = await setup({ gateComments: true });
  for (const [method, path] of [['POST', `/api/artifacts/${meta.id}/comments`], ['POST', '/api/comments/c1/replies'], ['PATCH', '/api/comments/c1']] as const) {
    const r = await on.rest(method, path, {});
    assert.equal(r.status, 503, `${method} ${path}`);
  }
  assert.ok(on.sw.calls.every((c) => c.op === 'comment_write'));
  assert.notEqual((await on.rest('GET', `/api/artifacts/${meta.id}/comments`)).status, 503);
});

test('writeOpFor classifies the route table: reads and unknown paths have no op', () => {
  for (const method of ['GET', 'HEAD']) assert.equal(writeOpFor(method, '/api/artifacts'), undefined);
  assert.equal(writeOpFor('POST', '/api/artifacts/art_x/upload/ut1.abc'), undefined, 'upload redemption is gated inside redeemUpload');
  assert.equal(writeOpFor('POST', '/api/artifacts/art_x/cap/db'), undefined, 'capability routes gate where the caller is resolved');
  assert.equal(writeOpFor('PUT', '/api/artifacts'), undefined);
  assert.equal(writeOpFor('POST', '/nope'), undefined);
  // Only implemented route shapes count: typos and extra segments are not writes.
  for (const [method, path] of [
    ['POST', '/api/webhooks/not/a/route'], ['POST', '/api/webhooks/w1/typo'], ['POST', '/api/artifacts/art_x/access/typo'],
    ['POST', '/api/artifacts/art_x/state/k/extra'], ['PUT', '/api/artifacts/art_x/state'], ['POST', '/api/artifacts/art_x/embeds/g/x'],
    ['POST', '/api/artifacts/art_x/anything'], ['POST', '/api/comments/c1'], ['GET', '/api/artifacts/art_x/access/codes'],
  ] as const) assert.equal(writeOpFor(method, path), undefined, `${method} ${path}`);
  assert.equal(writeOpFor('POST', '/api/artifacts/art_x/embeds'), 'embed_write');
  assert.equal(writeOpFor('DELETE', '/api/artifacts/art_x/embeds/g1'), 'embed_write');
  assert.equal(writeOpFor('POST', '/api/artifacts/art_x/embeds', false), undefined, 'embed routes are absent when embeds are off');
});

test('upload redeem: a paused redeem refuses BEFORE the ticket is spent, and the same URL works after resume', async () => {
  const takes: string[] = [];
  const inner = createMemoryTicketLedger();
  const ledger: UploadTicketLedger = {
    capabilities: inner.capabilities,
    put: (record) => inner.put(record),
    take: (id, now) => (takes.push(id), inner.take(id, now)),
  };
  const { rest, api, sw, deps } = await setup({ ledger });
  sw.set({ open: true });
  const minted = (await (await rest('POST', '/api/uploads', { operation: 'publish', title: 'Big' })).json()) as { url: string };
  const put = (body: BodyInit = PAGE, headers: Record<string, string> = {}) => api(new Request(minted.url, { method: 'PUT', body, headers }));

  sw.set(PAUSED);
  sw.calls.length = 0;
  const refused = await put();
  assert.equal(refused.status, 503);
  assert.equal(refused.headers.get('retry-after'), '120');
  assert.equal(((await refused.json()) as { error: string }).error, 'unavailable');
  assert.deepEqual(takes, [], 'the ledger was never asked to spend the ticket');
  assert.deepEqual(sw.calls, [{ op: 'upload_redeem' }], 'no principal: the ticket is the credential');
  assert.deepEqual(await listArtifacts(deps, 'alex'), []);

  sw.set({ open: true });
  const ok = await put();
  assert.equal(ok.status, 201);
  assert.equal(takes.length, 1);
  assert.equal((await listArtifacts(deps, 'alex')).length, 1);
});

test('upload redeem order: a forged, expired, wrong-scope or oversize request never reaches the gate', async () => {
  const { rest, api, sw, deps } = await setup();
  sw.set({ open: true });
  const minted = (await (await rest('POST', '/api/uploads', { operation: 'publish', title: 'T' })).json()) as { url: string; maxBytes: number };
  sw.set(PAUSED);
  sw.calls.length = 0;

  const forged = await api(new Request(`${BASE}/api/artifacts/new/upload/ut1.fake.new.9999999999.deadbeef`, { method: 'PUT', body: PAGE }));
  assert.equal(forged.status, 403);
  assert.doesNotMatch(await forged.text(), /paus|maintenance/i);

  const wrongScope = await api(new Request(minted.url.replace('/new/', '/art_aaaaaaaaaaaaaaaa/'), { method: 'PUT', body: PAGE }));
  assert.equal(wrongScope.status, 403);

  const big = await api(new Request(minted.url, { method: 'PUT', body: PAGE, headers: { 'content-length': String(minted.maxBytes + 1) } }));
  assert.equal(big.status, 413, 'an honest oversize is refused as before');
  assert.deepEqual(sw.calls, []);
  assert.equal(deps.writeGate, sw.gate);
});

test('a gate that throws its own unavailable error is honoured; any other throw fails closed as a 500', async () => {
  const own = await setup({ gate: { check: () => { throw unavailable('Migrating', { retryAfterSeconds: 7 }); } } });
  const r = await own.rest('POST', '/api/artifacts', { title: 'T', html: PAGE });
  assert.equal(r.status, 503);
  assert.equal(r.headers.get('retry-after'), '7');
  assert.equal((await own.call('artifact_publish', { title: 'T', html: PAGE })).body.error, 'unavailable');

  const broken = await setup({ gate: { check: () => { throw new Error('flag store down'); } } });
  const failed = await broken.rest('POST', '/api/artifacts', { title: 'T', html: PAGE });
  assert.equal(failed.status, 500);
  assert.doesNotMatch(await failed.text(), /flag store/);
  assert.deepEqual(await listArtifacts(broken.deps, 'alex'), []);
});

test('a malformed gate answer counts as closed, with the default message', async () => {
  for (const answer of [undefined, null, {}, { open: 'yes' }, { open: false }]) {
    const { call } = await setup({ gate: { check: () => answer as never } });
    const { body } = await call('artifact_publish', { title: 'T', html: PAGE });
    assert.equal(body.error, 'unavailable', JSON.stringify(answer));
    assert.equal(body.message, DEFAULT_PAUSED_MESSAGE);
    assert.equal(body.retryAfterSeconds, undefined);
  }
});

test('an async gate is awaited', async () => {
  const { call } = await setup({ gate: { check: async () => { await Promise.resolve(); return { open: false, message: 'later' }; } } });
  assert.equal((await call('artifact_publish', { title: 'T', html: PAGE })).body.message, 'later');
});

test('capability and data routes: writes are gated after the viewer is resolved, reads are not', async () => {
  const h = await memoryHarness();
  const sw = switchable({ open: true });
  const deps = { ...h.deps, writeGate: sw.gate };
  const api = createApiHandler({ deps, auth: anonymousAuth('alex'), baseUrl: BASE });
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex', capabilities: { db: {}, comments: {} } });
  const send = (method: string, path: string, body?: unknown) =>
    api(new Request(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const id = meta.id;

  const write = await send('PUT', `/api/artifacts/${id}/data/notes/n1`, { data: { a: 1 } });
  assert.equal(write.status, 200);

  sw.set(PAUSED);
  sw.calls.length = 0;
  for (const [method, path, body] of [
    ['PUT', `/api/artifacts/${id}/data/notes/n1`, { data: { a: 2 } }],
    ['PATCH', `/api/artifacts/${id}/data/notes/n1`, { data: { a: 3 } }],
    ['DELETE', `/api/artifacts/${id}/data/notes/n1`, undefined],
    ['POST', `/api/artifacts/${id}/data`, { ops: [] }],
    ['POST', `/api/artifacts/${id}/cap/db`, { op: 'set', args: { path: 'notes/n1', data: {} } }],
    ['POST', `/api/artifacts/${id}/cap/db`, { op: 'delete', args: { path: 'notes/n1' } }],
  ] as const) {
    const r = await send(method, path, body);
    assert.equal(r.status, 503, `${method} ${path}`);
    assert.equal(r.headers.get('retry-after'), '120');
  }
  assert.ok(sw.calls.every((c) => c.op === 'data_write'));

  sw.calls.length = 0;
  assert.equal((await send('GET', `/api/artifacts/${id}/data/notes/n1`)).status, 200);
  assert.equal((await send('GET', `/api/artifacts/${id}/data/notes`)).status, 200);
  assert.equal((await send('GET', `/api/artifacts/${id}/cap`)).status, 200);
  assert.equal((await send('POST', `/api/artifacts/${id}/cap/db`, { op: 'get', args: { path: 'notes/n1' } })).status, 200);
  assert.equal((await send('POST', `/api/artifacts/${id}/cap/db`, { op: 'query', args: { path: 'notes' } })).status, 200);
  assert.deepEqual(sw.calls, []);

  // The page's own comments are open unless the host opts in.
  const comment = await send('POST', `/api/artifacts/${id}/cap/comments`, { op: 'create', args: { text: 'hi', anchor: {} } });
  assert.notEqual(comment.status, 503);
  assert.deepEqual(sw.calls, []);
});

test('an unknown or mistyped route stays a 404 while paused', async () => {
  const { rest, deps } = await setup();
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  for (const path of ['/api/webhooks/not/a/route', `/api/artifacts/${meta.id}/access/typo`, '/api/nowhere']) {
    assert.equal((await rest('POST', path, {})).status, 404, path);
  }
});

test('an anonymous share-link visitor cannot learn the pause state through the page comments capability', async () => {
  for (const gateComments of [false, true]) {
    const h = await memoryHarness();
    const sw = switchable({ open: true });
    const deps = { ...h.deps, writeGate: sw.gate, ...(gateComments ? { gateComments: true } : {}) };
    const api = createApiHandler({ deps, auth: bearerAuth({ tok_alex: 'alex' }), baseUrl: BASE });
    const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex', capabilities: { comments: {} } });
    const shared = await api(new Request(`${BASE}/api/artifacts/${meta.id}/share`, { method: 'POST', headers: { authorization: 'Bearer tok_alex', 'content-type': 'application/json' }, body: '{}' }));
    const token = ((await shared.json()) as { shareUrl: string }).shareUrl.split('/s/')[1]!;
    const visit = () => api(new Request(`${BASE}/api/artifacts/${meta.id}/cap/comments`, {
      method: 'POST',
      headers: { 'x-artifactkit-share': token, 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'create', args: { text: 'hi', anchor: {} } }),
    }));
    const open = await visit();
    sw.set(PAUSED);
    sw.calls.length = 0;
    const closed = await visit();
    assert.equal(closed.status, open.status, `gateComments=${gateComments}: same answer open and paused`);
    assert.notEqual(closed.status, 503);
    assert.deepEqual(sw.calls, []);
  }
});

test('an anonymous share-link visitor cannot learn the pause state through the data routes', async () => {
  const h = await memoryHarness();
  const sw = switchable({ open: true });
  const deps = { ...h.deps, writeGate: sw.gate };
  const api = createApiHandler({ deps, auth: bearerAuth({ tok_alex: 'alex' }), baseUrl: BASE });
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex', capabilities: { db: {} } });
  const shared = await api(new Request(`${BASE}/api/artifacts/${meta.id}/share`, { method: 'POST', headers: { authorization: 'Bearer tok_alex', 'content-type': 'application/json' }, body: '{}' }));
  const token = ((await shared.json()) as { shareUrl: string }).shareUrl.split('/s/')[1]!;
  const visit = (method: string, path: string, body?: unknown) => api(new Request(`${BASE}/api/artifacts/${meta.id}${path}`, {
    method, headers: { 'x-artifactkit-share': token, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const calls: [string, string, unknown][] = [['PUT', '/data/notes/n1', { data: {} }], ['PATCH', '/data/notes/n1', { data: {} }], ['DELETE', '/data/notes/n1', undefined], ['POST', '/data', { ops: [] }], ['POST', '/cap/db', { op: 'set', args: { path: 'notes/n1', data: {} } }]];
  const open = await Promise.all(calls.map(([m, p, b]) => visit(m, p, b)));
  sw.set(PAUSED);
  sw.calls.length = 0;
  for (const [i, [m, p, b]] of calls.entries()) {
    const closed = await visit(m, p, b);
    assert.equal(closed.status, open[i]!.status, `${m} ${p}`);
    assert.notEqual(closed.status, 503);
  }
  assert.deepEqual(sw.calls, []);
});
