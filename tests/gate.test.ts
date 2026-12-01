/**
 * The email gate (ADR 0004): off by default, and when on it stands between a share link and the
 * artifact without ever putting the artifact's HTML in a pre-gate response.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createArtifactHandler } from '../src/http/handler.ts';
import { mintPass, PASS_TTL_SECONDS, GATE_COOKIE } from '../src/application/gate.ts';
import { mintViewToken, publishArtifact, shareArtifact } from '../src/application/artifacts.ts';
import { asArtifactId } from '../src/domain/artifact/artifact.ts';
import { createMemoryLeadStore } from '../src/adapters/memory/lead.ts';
import { createFsLeadStore } from '../src/adapters/fs/lead.ts';
import { memoryHarness, PAGE } from './helpers.ts';

const HOST = 'artifacts.example.com';
const START = 1_000_000;

interface Captured {
  name: string;
  distinctId: string;
  properties: Record<string, string | number | boolean>;
}

async function setup(options: { gate: boolean } = { gate: true }) {
  const harness = await memoryHarness();
  const { meta } = await publishArtifact(harness.deps, { title: 'Q1 plan', html: PAGE, owner: 'sean' });
  const { token } = await shareArtifact(harness.deps, { id: meta.id, by: 'sean' });

  const leads = createMemoryLeadStore();
  const captured: Captured[] = [];
  const analytics = {
    async capture(event: Captured) {
      captured.push(event);
    },
  };

  let now = START;
  const handler = createArtifactHandler({
    deps: harness.deps,
    artifactsHost: HOST,
    frameAncestors: [],
    nowSeconds: () => now,
    ...(options.gate ? { gate: { enabled: true, leads, analytics } } : {}),
  });

  return {
    ...harness,
    id: meta.id,
    shareToken: token,
    leads,
    captured,
    handler,
    advance: (seconds: number) => {
      now += seconds;
      return now;
    },
  };
}

const get = (path: string, extra: Record<string, string> = {}) =>
  new Request(`https://${HOST}${path}`, { headers: { host: HOST, ...extra } });

const post = (path: string, fields: Record<string, string>, extra: Record<string, string> = {}) =>
  new Request(`https://${HOST}${path}`, {
    method: 'POST',
    headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded', ...extra },
    body: new URLSearchParams(fields).toString(),
  });

const cookieFrom = (response: Response): string => {
  const header = response.headers.get('set-cookie') ?? '';
  const match = /__Host-akg=([^;]+)/.exec(header);
  assert.ok(match?.[1], `expected a pass cookie, got: ${header}`);
  return match[1];
};

test('a gated share link serves the gate page and never the artifact', async () => {
  const { handler, shareToken } = await setup();
  const response = await handler(get(`/s/${shareToken}`));

  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(!html.includes('<h1>Hello</h1>'), 'the artifact body must not be in a pre-gate response');
  assert.doesNotMatch(html, /World<\/p>/, 'the artifact body must not be in a pre-gate response');
  assert.match(html, /<form method="post" action="\/s\/[A-Za-z0-9_-]{43}">/);
  assert.match(html, /<input[^>]+name="email"[^>]+type="email"/);

  const csp = response.headers.get('content-security-policy') ?? '';
  assert.match(csp, /form-action 'self'/);
  assert.doesNotMatch(csp, /sandbox/, 'the gate is our document, not a sandboxed artifact');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
});

test('an invalid email re-serves the gate page and stores nothing', async () => {
  const { handler, shareToken, leads, captured, id } = await setup();
  const response = await handler(post(`/s/${shareToken}`, { email: 'not-an-email' }));

  assert.equal(response.status, 400);
  const html = await response.text();
  assert.match(html, /needs exactly one @/);
  assert.match(html, /<form/, 'the page is re-served, not a bare error');
  assert.ok(!html.includes('<h1>Hello</h1>'));
  assert.equal(response.headers.get('set-cookie'), null);
  assert.deepEqual(await leads.list(id), []);
  assert.equal(captured.length, 0);
});

test('a valid email stores exactly one lead, emits one event, and mints a pass', async () => {
  const { handler, shareToken, leads, captured, id } = await setup();
  const response = await handler(post(`/s/${shareToken}`, { email: '  Reader@Example.com ' }));

  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), `/s/${shareToken}`);

  const header = response.headers.get('set-cookie') ?? '';
  assert.match(header, /^__Host-akg=/);
  assert.match(header, /; Path=\//);
  assert.match(header, /; Secure/);
  assert.match(header, /; HttpOnly/);
  assert.match(header, /; SameSite=Lax/);
  assert.match(header, new RegExp(`; Max-Age=${PASS_TTL_SECONDS}`));

  const stored = await leads.list(id);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.email, 'Reader@Example.com', 'stored as typed, trimmed');

  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.name, 'artifact.lead.captured');
  assert.equal(captured[0]?.distinctId, 'Reader@Example.com');
  assert.deepEqual(captured[0]?.properties, { artifact_id: id, version: 1 });
});

test('a valid pass serves the artifact and does not store the lead again', async () => {
  const { handler, shareToken, leads, captured, id } = await setup();
  const submitted = await handler(post(`/s/${shareToken}`, { email: 'reader@example.com' }));
  const pass = cookieFrom(submitted);

  const response = await handler(get(`/s/${shareToken}`, { cookie: `${GATE_COOKIE}=${pass}` }));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), PAGE);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('vary'), 'Cookie');

  assert.equal((await leads.list(id)).length, 1);
  assert.equal(captured.length, 1);
});

test('an expired pass is refused and re-serves the gate page', async () => {
  const { handler, deps, shareToken, leads, id, advance } = await setup();
  const pass = await mintPass(deps, { id, exp: START + 10 });
  advance(11);

  const response = await handler(get(`/s/${shareToken}`, { cookie: `${GATE_COOKIE}=${pass}` }));
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<form/, 'the expired reader sees the gate again, not the artifact');
  assert.ok(!html.includes('<h1>Hello</h1>'));
  assert.deepEqual(await leads.list(id), []);
});

test('a tampered pass is refused, and a pass for one artifact opens no other', async () => {
  const { handler, deps, shareToken, id, leads } = await setup();
  const pass = await mintPass(deps, { id, exp: START + 3600 });
  const tampered = `${pass.slice(0, pass.lastIndexOf('.'))}.deadbeef`;

  const refused = await handler(get(`/s/${shareToken}`, { cookie: `${GATE_COOKIE}=${tampered}` }));
  assert.equal(refused.status, 200);
  assert.match(await refused.text(), /<form/);

  const other = await publishArtifact(deps, { title: 'Other', html: PAGE, owner: 'sean' });
  const wrongScope = await mintPass(deps, { id: other.meta.id, exp: START + 3600 });
  const mismatched = await handler(get(`/s/${shareToken}`, { cookie: `${GATE_COOKIE}=${wrongScope}` }));
  assert.match(await mismatched.text(), /<form/);
  assert.deepEqual(await leads.list(id), []);
});

test('staff views are never gated, with the gate on', async () => {
  const { handler, deps, id } = await setup();
  const token = await mintViewToken(deps, { id, exp: START + 300 });
  const response = await handler(get(`/v/${id}?t=${encodeURIComponent(token)}`));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), PAGE);
});

test('with the gate unconfigured, a share link behaves exactly as before', async () => {
  const { handler, shareToken, deps, id } = await setup({ gate: false });

  const shared = await handler(get(`/s/${shareToken}`));
  assert.equal(shared.status, 200);
  assert.equal(await shared.text(), PAGE);
  assert.equal(shared.headers.get('cache-control'), 'private, max-age=60');

  // No POST surface exists when there is nothing to capture into.
  assert.equal((await handler(post(`/s/${shareToken}`, { email: 'reader@example.com' }))).status, 405);
  assert.equal((await handler(get(`/v/${id}`))).status, 403);
});

test('a honeypot hit stores nothing and grants no pass', async () => {
  const { handler, shareToken, leads, captured, id } = await setup();
  const response = await handler(post(`/s/${shareToken}`, { email: 'reader@example.com', website: 'http://spam.example' }));

  assert.equal(response.status, 400);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.deepEqual(await leads.list(id), []);
  assert.equal(captured.length, 0);
});

test('the fs lead store dedupes an address and prunes by capture date', async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifactkit-leads-'));
  const leads = createFsLeadStore(root);
  const id = asArtifactId('art_0123456789abcdef');

  assert.equal(await leads.record({ artifactId: id, email: 'Reader@Example.com', version: 1, capturedAt: '2026-01-01T00:00:00.000Z' }), true);
  assert.equal(await leads.record({ artifactId: id, email: 'reader@example.com', version: 2, capturedAt: '2026-01-02T00:00:00.000Z' }), false);
  assert.equal(await leads.count(id), 1);
  assert.equal((await leads.list(id))[0]?.version, 1, 'the first capture wins');

  assert.equal(await leads.prune('2026-06-01T00:00:00.000Z'), 1);
  assert.equal(await leads.count(id), 0);
});
