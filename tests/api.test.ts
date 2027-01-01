import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiHandler } from '../src/http/api.ts';
import { createApp } from '../src/http/app.ts';
import { anonymousAuth, bearerAuth } from '../src/mcp/auth.ts';
import { memoryInterest, createInterest } from '../src/interest/index.ts';
import { memoryHarness, PAGE } from './helpers.ts';

async function api(auth = anonymousAuth('alex')) {
  const harness = await memoryHarness();
  const handler = createApiHandler({ deps: harness.deps, auth, baseUrl: 'https://artifactkit.dev' });
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    handler(
      new Request(`https://artifactkit.dev${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return { ...harness, call, handler };
}

test('the REST surface publishes, reads and versions like the MCP tools do', async () => {
  const { call } = await api();

  const created = await call('POST', '/api/artifacts', { title: 'Q1 plan', html: PAGE });
  assert.equal(created.status, 201);
  const artifact = (await created.json()) as { id: string; version: number; url: string };
  assert.match(artifact.id, /^art_/);
  assert.equal(artifact.url, `https://artifactkit.dev/v/${artifact.id}`);

  const read = (await (await call('GET', `/api/artifacts/${artifact.id}`)).json()) as { html: string };
  assert.equal(read.html, PAGE);

  const patched = await call('PATCH', `/api/artifacts/${artifact.id}`, {
    expectedVersion: 1,
    edits: [{ oldStr: '<h1>Hello</h1>', newStr: '<h1>Hi</h1>' }],
  });
  assert.equal(patched.status, 200);
  assert.equal(((await patched.json()) as { version: number }).version, 2);

  const stale = await call('PATCH', `/api/artifacts/${artifact.id}`, { expectedVersion: 1, html: PAGE });
  assert.equal(stale.status, 409);
  assert.equal(((await stale.json()) as { currentVersion: number }).currentVersion, 2);
});

test('list is owner-scoped and share links round-trip', async () => {
  const auth = bearerAuth({ 'tok-alex': 'alex', 'tok-priya': 'priya' });
  const { call } = await api(auth);
  const created = (await (
    await call('POST', '/api/artifacts', { title: 'T', html: PAGE }, { authorization: 'Bearer tok-alex' })
  ).json()) as { id: string };

  const mine = (await (
    await call('GET', '/api/artifacts', undefined, { authorization: 'Bearer tok-alex' })
  ).json()) as { artifacts: unknown[] };
  assert.equal(mine.artifacts.length, 1);

  const theirs = (await (
    await call('GET', '/api/artifacts', undefined, { authorization: 'Bearer tok-priya' })
  ).json()) as { artifacts: unknown[] };
  assert.equal(theirs.artifacts.length, 0);

  const denied = await call('GET', `/api/artifacts/${created.id}`, undefined, { authorization: 'Bearer tok-priya' });
  assert.equal(denied.status, 403);

  const share = (await (
    await call('POST', `/api/artifacts/${created.id}/share`, {}, { authorization: 'Bearer tok-alex' })
  ).json()) as { shareUrl: string };
  assert.match(share.shareUrl, /^https:\/\/artifactkit\.dev\/s\/[A-Za-z0-9_-]{43}$/);

  // The same field the MCP tool and the CLI send: a passphrase on the link, and "" to remove it.
  const protectedShare = (await (
    await call('POST', `/api/artifacts/${created.id}/share`, { password: 'correct horse' }, { authorization: 'Bearer tok-alex' })
  ).json()) as { shareUrl: string; passwordProtected: boolean };
  assert.equal(protectedShare.passwordProtected, true);
  assert.equal(protectedShare.shareUrl, share.shareUrl, 'protecting a live link keeps it');
  const cleared = (await (
    await call('POST', `/api/artifacts/${created.id}/share`, { password: '' }, { authorization: 'Bearer tok-alex' })
  ).json()) as { passwordProtected: boolean };
  assert.equal(cleared.passwordProtected, false);

  const revoked = await call('DELETE', `/api/artifacts/${created.id}/share`, undefined, { authorization: 'Bearer tok-alex' });
  assert.equal(revoked.status, 200);
});

test('a missing token is a 401 with the fix in the message', async () => {
  const { call } = await api(bearerAuth({ 'tok-a': 'alex' }));
  const response = await call('GET', '/api/artifacts');
  assert.equal(response.status, 401);
  assert.match(((await response.json()) as { message: string }).message, /bearer/i);
});

test('comments can be opened and read back with a binding', async () => {
  const { call } = await api();
  const created = (await (await call('POST', '/api/artifacts', { title: 'T', html: PAGE })).json()) as { id: string };

  const opened = await call('POST', `/api/artifacts/${created.id}/comments`, {
    body: 'Lead with the timeline',
    anchorId: 'h2:aaa:1',
    anchorText: 'What changes for partners',
  });
  assert.equal(opened.status, 201);

  const anchors = encodeURIComponent(JSON.stringify([{ id: 'h2:aaa:1', kind: 'h2', text: 'What changes for partners' }]));
  const listed = (await (await call('GET', `/api/artifacts/${created.id}/comments?anchors=${anchors}`)).json()) as {
    threads: { binding: { status: string } }[];
  };
  assert.equal(listed.threads[0]?.binding.status, 'bound');

  const orphaned = (await (
    await call('GET', `/api/artifacts/${created.id}/comments?anchors=${encodeURIComponent('[]')}`)
  ).json()) as { threads: { binding: { status: string } }[] };
  assert.equal(orphaned.threads[0]?.binding.status, 'orphaned');
});

test('/openapi.json is a valid 3.1 document covering every route', async () => {
  const { call, handler } = await api();
  const response = await call('GET', '/openapi.json');
  assert.equal(response.status, 200);
  const doc = (await response.json()) as {
    openapi: string;
    paths: Record<string, Record<string, unknown>>;
    components: { securitySchemes: Record<string, unknown> };
  };
  assert.equal(doc.openapi, '3.1.0');
  assert.ok(doc.components.securitySchemes.bearerAuth);
  for (const route of handler.routes) {
    assert.ok(doc.paths[route.path], `missing path ${route.path}`);
    const method = route.method.toLowerCase();
    if (route.path.includes('{')) continue;
    assert.ok(doc.paths[route.path]?.[method], `missing ${method} ${route.path}`);
  }
});

test('/docs renders Scalar against that document', async () => {
  const { call } = await api();
  const response = await call('GET', '/docs');
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /data-url="\/openapi\.json"/);
  assert.match(html, /@scalar\/api-reference/);
});

test('unknown routes answer with the route table', async () => {
  const { call } = await api();
  const response = await call('GET', '/api/nope');
  assert.equal(response.status, 404);
  const body = (await response.json()) as { error: string; routes: unknown[] };
  assert.equal(body.error, 'not_found');
  assert.ok(Array.isArray(body.routes));
});

test('the app routes interest votes without auth and counts them', async () => {
  const harness = await memoryHarness();
  const store = memoryInterest();
  const app = createApp({
    deps: harness.deps,
    auth: anonymousAuth('alex'),
    artifactsHost: '',
    frameAncestors: [],
    interest: createInterest(store),
  });

  const vote = await app(
    new Request('https://artifactkit.dev/api/interest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ verdict: 'yes', note: 'I would point q1.example.com at it', source: 'landing' }),
    }),
  );
  assert.equal(vote.status, 201);
  assert.deepEqual(((await vote.json()) as { counts: unknown }).counts, { yes: 1, maybe: 0, no: 0 });

  const counts = (await (await app(new Request('https://artifactkit.dev/api/interest'))).json()) as {
    counts: { yes: number };
  };
  assert.equal(counts.counts.yes, 1);
  assert.equal(store.votes[0]?.note, 'I would point q1.example.com at it');

  const bad = await app(
    new Request('https://artifactkit.dev/api/interest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ verdict: 'definitely' }),
    }),
  );
  assert.equal(bad.status, 400);
});

test('artifact state: write, read, compare-and-set, list, delete', async () => {
  const { call } = await api();
  const created = await call('POST', '/api/artifacts', { title: 'Graph', html: PAGE });
  const { id } = (await created.json()) as { id: string };

  const put = await call('PUT', `/api/artifacts/${id}/state/zoom`, { value: '{"k":2.5}' });
  assert.equal(put.status, 201);
  assert.equal(((await put.json()) as { rev: number }).rev, 1);

  const read = (await (await call('GET', `/api/artifacts/${id}/state/zoom`)).json()) as { value: string; rev: number };
  assert.equal(read.value, '{"k":2.5}');

  // Shared state is refused until the artifact is actually shared.
  const shared = await call('PUT', `/api/artifacts/${id}/state/zoom?scope=shared`, { value: 'x' });
  assert.equal(shared.status, 400);

  // Compare-and-set: the first wins, the second is a 409 rather than an overwrite.
  assert.equal((await call('PUT', `/api/artifacts/${id}/state/zoom`, { value: 'a', expectRev: 1 })).status, 201);
  const stale = await call('PUT', `/api/artifacts/${id}/state/zoom`, { value: 'b', expectRev: 1 });
  assert.equal(stale.status, 409);
  assert.equal(((await stale.json()) as { currentRev?: number }).currentRev, 2);

  const listed = (await (await call('GET', `/api/artifacts/${id}/state?prefix=zo`)).json()) as { keys: { key: string }[] };
  assert.deepEqual(listed.keys.map((entry) => entry.key), ['zoom']);

  assert.equal((await call('DELETE', `/api/artifacts/${id}/state/zoom`)).status, 200);
  assert.equal((await call('GET', `/api/artifacts/${id}/state/zoom`)).status, 404);
});

test('state and comment routes check the owner without downloading the page', async (t) => {
  const { call, deps } = await api();
  const { id } = (await (await call('POST', '/api/artifacts', { title: 'Board', html: PAGE })).json()) as { id: string };
  const download = t.mock.method(deps.bodies, 'get');

  assert.equal((await call('PUT', `/api/artifacts/${id}/state/zoom`, { value: '1' })).status, 201);
  assert.equal((await call('GET', `/api/artifacts/${id}/state/zoom`)).status, 200);
  const opened = await call('POST', `/api/artifacts/${id}/comments`, { body: 'Nice' });
  assert.equal(opened.status, 201);
  const thread = (await opened.json()) as { id: string };
  assert.equal((await call('GET', `/api/artifacts/${id}/comments`)).status, 200);
  assert.equal((await call('POST', `/api/comments/${thread.id}/replies`, { body: 'Thanks' })).status, 201);
  assert.equal((await call('POST', `/api/artifacts/${id}/comments`, { body: 'When?', version: 9 })).status, 404);

  assert.equal(download.mock.callCount(), 0);
});

test('activity: publish shows up, the cursor advances, and waiting picks up a state change', async () => {
  const { call } = await api();
  const created = await call('POST', '/api/artifacts', { title: 'Graph', html: PAGE });
  const { id } = (await created.json()) as { id: string };

  const first = (await (await call('GET', `/api/artifacts/${id}/events?after=0`)).json()) as {
    events: { seq: number; event: { type: string } }[];
    cursor: number;
  };
  assert.deepEqual(first.events.map((entry) => entry.event.type), ['artifact.published']);
  assert.equal(first.cursor, first.events[0]?.seq);

  // Nothing since the cursor, and wait=0 means we are told so immediately.
  const empty = (await (await call('GET', `/api/artifacts/${id}/events?after=${first.cursor}`)).json()) as { events: unknown[] };
  assert.deepEqual(empty.events, []);

  // A state write lands in the same stream, so a session watching the cursor sees page activity too.
  await call('PUT', `/api/artifacts/${id}/state/zoom`, { value: '1' });
  const next = (await (await call('GET', `/api/artifacts/${id}/events?after=${first.cursor}&wait=1`)).json()) as {
    events: { event: { type: string; key?: string } }[];
  };
  assert.deepEqual(next.events.map((entry) => entry.event.type), ['artifact.state.changed']);
  assert.equal(next.events[0]?.event.key, 'zoom');
});

test('polling the owner and viewer cursors reads metadata without loading version bodies', async () => {
  const { deps, call } = await api();
  const created = await (await call('POST', '/api/artifacts', { title: 'Cursor cost', html: PAGE })).json() as { id: string };
  const handler = createApiHandler({
    deps: { ...deps, bodies: { ...deps.bodies, get: async () => { throw new Error('Unexpected body read on cursor poll'); } } },
    auth: anonymousAuth('alex'),
  });
  for (const route of ['events', 'cap/events']) {
    const response = await handler(new Request('https://kit.test/api/artifacts/' + created.id + '/' + route));
    assert.equal(response.status, 200, route);
    assert.ok(Array.isArray((await response.json()).events));
  }
});

test('webhooks: subscribe, publish, drain, rotate, remove', async () => {
  const { call, deliveries } = await api();

  const created = await call('POST', '/api/webhooks', { url: 'https://example.com/hooks', kinds: ['artifact.version.published'] });
  assert.equal(created.status, 201);
  const subscription = ((await created.json()) as { subscription: { id: string; secret: string } }).subscription;
  assert.match(subscription.secret, /^whsec_/);

  const artifact = (await (await call('POST', '/api/artifacts', { title: 'Q1', html: PAGE })).json()) as { id: string };
  assert.equal(artifact.id.length > 0, true);

  const drained = (await (await call('POST', '/api/webhooks/drain', {})).json()) as { delivered: number };
  assert.equal(drained.delivered, 1);
  assert.deepEqual(deliveries.map((delivery) => delivery.kind), ['artifact.version.published']);

  const rotated = await call('POST', `/api/webhooks/${subscription.id}/rotate`);
  assert.equal(rotated.status, 201);
  assert.notEqual(((await rotated.json()) as { subscription: { secret: string } }).subscription.secret, subscription.secret);

  const listed = (await (await call('GET', '/api/webhooks')).json()) as { subscriptions: unknown[] };
  assert.equal(listed.subscriptions.length, 1);

  assert.equal((await call('DELETE', `/api/webhooks/${subscription.id}`)).status, 200);
  assert.equal(((await (await call('GET', '/api/webhooks')).json()) as { subscriptions: unknown[] }).subscriptions.length, 0);
});

test('comment routes enforce owner isolation and real displayed versions', async () => {
  const { call } = await api(bearerAuth({ a: 'alice', b: 'bob' }));
  const alice = { authorization: 'Bearer a' }, bob = { authorization: 'Bearer b' };
  const created = await (await call('POST', '/api/artifacts', { title: 'Private', html: PAGE }, alice)).json() as { id: string };
  const path = `/api/artifacts/${created.id}/comments`;
  assert.equal((await call('GET', path, undefined, bob)).status, 403);
  assert.equal((await call('POST', path, { body: 'Intrusion', version: 1 }, bob)).status, 403);
  assert.equal((await call('POST', path, { body: 'Wrong version', version: 99 }, alice)).status, 404);
  assert.equal((await call('POST', path, { body: 'Bad version', version: -1 }, alice)).status, 400);
  const thread = await (await call('POST', path, { body: 'Review', version: 1, anchorId: 'h1:hello:1', anchorText: 'Hello' }, alice)).json() as { id: string };
  assert.equal((await call('POST', `/api/comments/${thread.id}/replies`, { body: 'Intrusion' }, bob)).status, 403);
  assert.equal((await call('PATCH', `/api/comments/${thread.id}`, { status: 'resolved' }, bob)).status, 403);
  assert.equal((await call('POST', `/api/comments/${thread.id}/replies`, { body: 'Owner reply' }, alice)).status, 201);
});

test('publishing contract reports effective page limits and ticket availability behind authentication', async () => {
  const { deps } = await api();
  const handler = createApiHandler({ deps: { ...deps, limits: { ...((await import('../src/domain/policy/contract.ts')).DEFAULT_LIMITS), maxBytes: 12345 } }, auth: bearerAuth({ tok: 'alex' }) });
  const request = (method = 'GET', token?: string) => handler(new Request('https://kit.test/api/contract', { method, headers: token ? { authorization: `Bearer ${token}` } : {} }));
  assert.equal((await request()).status, 401);
  const response = await request('GET', 'tok');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { limits: { maxBytes: 12345 }, uploadTickets: false });
  const head = await request('HEAD', 'tok');
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  assert.equal((await request('POST', 'tok')).status, 405);
});
