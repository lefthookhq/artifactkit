import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_RULES, canIssueToken, canPublish, canUpdate, expiryFrom } from '../src/demo/quota.ts';
import { createDemoTokens, memoryTokenStore, DemoTokenError, hashToken } from '../src/demo/tokens.ts';

test('the demo allows one artifact, five versions, 256 KB, seven days', () => {
  assert.equal(DEMO_RULES.artifactsPerToken, 1);
  assert.equal(canPublish({ artifacts: 0, bytes: 1024 }).ok, true);
  const second = canPublish({ artifacts: 1, bytes: 1024 });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.reason, 'artifact_quota');

  const tooBig = canPublish({ artifacts: 0, bytes: DEMO_RULES.maxBytes + 1 });
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.equal(tooBig.reason, 'too_large');

  assert.equal(canUpdate(4).ok, true);
  assert.equal(canUpdate(5).ok, false);
});

test('token issuance is rate limited per address per day', () => {
  assert.equal(canIssueToken(0).ok, true);
  assert.equal(canIssueToken(1).ok, true);
  const third = canIssueToken(2);
  assert.equal(third.ok, false);
  if (!third.ok) {
    assert.equal(third.reason, 'ip_quota');
    assert.equal(third.retryAfter, 86_400);
  }
});

test('tokens carry a seven-day expiry', () => {
  const now = new Date('2026-11-27T00:00:00Z');
  assert.equal(expiryFrom(now).toISOString(), '2026-12-04T00:00:00.000Z');
});

test('issue → authenticate round trip, with the token as the owner id', async () => {
  const store = memoryTokenStore();
  const tokens = createDemoTokens(store, { salt: 'test-salt' });
  const now = new Date('2026-11-27T00:00:00Z');

  const issued = await tokens.issue({ ip: '203.0.113.5', now });
  assert.match(issued.owner, /^demo_[0-9a-f]{12}$/);
  assert.equal(issued.token.length, 64);

  const record = await tokens.authenticate(issued.token, now);
  assert.equal(record.owner, issued.owner);
  // the store keeps a hash, never the token
  assert.equal(record.tokenHash, await hashToken(issued.token));
  assert.equal(record.tokenHash === issued.token, false);
});

test('an expired or unknown token is refused with a reason', async () => {
  const store = memoryTokenStore();
  const tokens = createDemoTokens(store, { salt: 'test-salt' });
  const issued = await tokens.issue({ ip: '203.0.113.5', now: new Date('2026-11-01T00:00:00Z') });

  await assert.rejects(
    () => tokens.authenticate(issued.token, new Date('2026-11-20T00:00:00Z')),
    (error: unknown) => error instanceof DemoTokenError && error.code === 'expired',
  );
  await assert.rejects(
    () => tokens.authenticate('nope', new Date('2026-11-02T00:00:00Z')),
    (error: unknown) => error instanceof DemoTokenError && error.code === 'unknown',
  );
});

test('one address cannot farm tokens, and publishing is counted per token', async () => {
  const store = memoryTokenStore();
  const tokens = createDemoTokens(store, { salt: 'test-salt' });
  const now = new Date('2026-11-27T00:00:00Z');

  await tokens.issue({ ip: '198.51.100.9', now });
  await tokens.issue({ ip: '198.51.100.9', now });
  await assert.rejects(
    () => tokens.issue({ ip: '198.51.100.9', now }),
    (error: unknown) => error instanceof DemoTokenError && error.code === 'ip_quota' && error.retryAfter === 86_400,
  );

  // a different address is unaffected
  assert.ok(await tokens.issue({ ip: '198.51.100.10', now }));
});

test('quota decisions name the limit and the way out', () => {
  const denial = canPublish({ artifacts: 1, bytes: 10 });
  assert.equal(denial.ok, false);
  if (!denial.ok) {
    assert.match(denial.message, /1 artifact per token/);
    assert.match(denial.message, /self-host/);
  }
});
