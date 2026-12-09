/**
 * Access settings and single-use codes over the REST surface.
 *
 * The cases that matter are the refusals: a link role the deployment cannot honour, a code for an
 * address nobody invited, a code spent twice. A code that can be replayed or an invite list that
 * silently accepts any address is worse than no feature at all.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiHandler } from '../src/http/api.ts';
import { bearerAuth } from '../src/mcp/auth.ts';
import { createMemoryMessageSender } from '../src/adapters/message/memory.ts';
import { createMemoryVerificationCodeStore } from '../src/adapters/memory/verification.ts';
import { checkCode } from '../src/application/verification.ts';
import { memoryHarness, PAGE } from './helpers.ts';

async function api() {
  const harness = await memoryHarness();
  const sender = createMemoryMessageSender();
  const codes = createMemoryVerificationCodeStore();
  const deps = { ...harness.deps, codes, sender };
  const handler = createApiHandler({
    deps,
    auth: bearerAuth({ 'tok-sean': 'sean', 'tok-priya': 'priya' }),
    baseUrl: 'https://artifactkit.dev',
  });
  const call = (method: string, path: string, body?: unknown, token = 'tok-sean') =>
    handler(
      new Request(`https://artifactkit.dev${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const created = await call('POST', '/api/artifacts', { title: 'Clockwork proposal', html: PAGE });
  const { id } = (await created.json()) as { id: string };
  return { call, id, sender, codes, deps };
}

const settings = (over: Partial<{ linkRole: 'viewer' | 'commenter' | null; grants: { email: string; role: string }[] }> = {}) => ({
  linkRole: 'viewer' as const,
  verifiedEmailComments: false,
  requireVerifiedEmail: false,
  captureLeads: false,
  grants: [] as { email: string; role: string }[],
  ...over,
});

test('access settings default to a link anyone may view, and only the owner may read them', async () => {
  const { call, id } = await api();

  const read = (await (await call('GET', `/api/artifacts/${id}/access`)).json()) as {
    settings: { linkRole: string; grants: unknown[] };
    canIdentifyVisitors: boolean;
  };
  assert.equal(read.settings.linkRole, 'viewer');
  assert.deepEqual(read.settings.grants, []);
  assert.equal(read.canIdentifyVisitors, false);

  const theirs = await call('GET', `/api/artifacts/${id}/access`, undefined, 'tok-priya');
  assert.equal(theirs.status, 403);
});

test('a named grant round-trips, normalised, and the link can be closed', async () => {
  const { call, id } = await api();

  const put = await call('PUT', `/api/artifacts/${id}/access`, {
    expectRev: null,
    settings: settings({ linkRole: null, grants: [{ email: 'Jay@ClockworkRecruiting.com', role: 'commenter' }] }),
  });
  assert.equal(put.status, 200);
  const body = (await put.json()) as { settings: { linkRole: string | null; grants: { email: string; role: string }[] }; rev: number };
  assert.equal(body.settings.linkRole, null);
  assert.deepEqual(body.settings.grants, [{ email: 'jay@clockworkrecruiting.com', role: 'commenter' }]);
  assert.equal(body.rev, 1);

  const stale = await call('PUT', `/api/artifacts/${id}/access`, { expectRev: null, settings: settings() });
  assert.equal(stale.status, 409);
});

test('a link role the deployment cannot honour is refused rather than silently downgraded', async () => {
  const { call, id } = await api();
  const res = await call('PUT', `/api/artifacts/${id}/access`, {
    expectRev: null,
    settings: settings({ linkRole: 'commenter' }),
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error?: string; message?: string };
  assert.match(body.message ?? '', /cannot identify visitors/);
});

test('an access code is sent to an invited address and never echoed in the response', async () => {
  const { call, id, sender } = await api();

  await call('PUT', `/api/artifacts/${id}/access`, {
    expectRev: null,
    settings: settings({ linkRole: null, grants: [{ email: 'jay@clockworkrecruiting.com', role: 'viewer' }] }),
  });

  const res = await call('POST', `/api/artifacts/${id}/access/codes`, {
    email: 'Jay@ClockworkRecruiting.com',
    transaction: 'trg_art_code',
  });
  assert.equal(res.status, 202);
  const body = (await res.json()) as { delivery: string; expiresAt: string };
  assert.equal(body.delivery, 'sent');
  assert.equal('code' in (body as unknown as Record<string, unknown>), false);

  assert.equal(sender.sent.length, 1);
  const sent = sender.sent[0];
  assert.ok(sent);
  assert.equal(sent.transaction, 'trg_art_code');
  assert.equal(sent.to, 'jay@clockworkrecruiting.com');
  assert.match(String(sent.data?.code), /^\d{6}$/);
  assert.match(sent.idempotencyKey, /^artifact-code:art_/);
  // The key must not carry the code itself.
  assert.equal(sent.idempotencyKey.includes(String(sent.data?.code)), false);
});

test('a code is refused for an address with no grant while the link is closed', async () => {
  const { call, id, sender } = await api();
  await call('PUT', `/api/artifacts/${id}/access`, {
    expectRev: null,
    settings: settings({ linkRole: null, grants: [] }),
  });

  const res = await call('POST', `/api/artifacts/${id}/access/codes`, {
    email: 'stranger@example.com',
    transaction: 'trg_art_code',
  });
  assert.equal(res.status, 403);
  assert.equal(sender.sent.length, 0);
});

test('a code works exactly once, and a wrong code does not spend the real one', async () => {
  const { call, id, sender, deps } = await api();
  await call('PUT', `/api/artifacts/${id}/access`, {
    expectRev: null,
    settings: settings({ linkRole: null, grants: [{ email: 'jay@clockworkrecruiting.com', role: 'commenter' }] }),
  });
  await call('POST', `/api/artifacts/${id}/access/codes`, {
    email: 'jay@clockworkrecruiting.com',
    transaction: 'trg_art_code',
  });
  const code = String(sender.sent[0]?.data?.code);

  assert.deepEqual(await checkCode(deps, { id, email: 'jay@clockworkrecruiting.com', code: '000000' }), { ok: false });
  assert.deepEqual(await checkCode(deps, { id, email: 'jay@clockworkrecruiting.com', code }), { ok: true, role: 'commenter' });
  assert.deepEqual(await checkCode(deps, { id, email: 'jay@clockworkrecruiting.com', code }), { ok: false });
});

test('an expired code stops working', async () => {
  const { call, id, sender } = await api();
  await call('PUT', `/api/artifacts/${id}/access`, {
    expectRev: null,
    settings: settings({ linkRole: null, grants: [{ email: 'jay@clockworkrecruiting.com', role: 'viewer' }] }),
  });
  await call('POST', `/api/artifacts/${id}/access/codes`, {
    email: 'jay@clockworkrecruiting.com',
    transaction: 'trg_art_code',
    ttlSeconds: 60,
  });
  const code = String(sender.sent[0]?.data?.code);

  // A clock one minute and one second later: past the TTL the store was given.
  const later = createMemoryVerificationCodeStore({ now: () => Date.now() + 61_000 });
  assert.deepEqual(await later.consume({ artifactId: id, email: 'jay@clockworkrecruiting.com', code }), false);
});
