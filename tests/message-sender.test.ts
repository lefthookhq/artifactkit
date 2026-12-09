/**
 * The message port and its adapters. What matters here is not that a request was made, but which
 * outcomes the caller can rely on: a `skipped` that is not an error, an idempotency key that
 * travels untouched, and a failure that throws instead of looking like success.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrewMessageSender } from '../src/adapters/message/brew.ts';
import { createHttpMessageSender } from '../src/adapters/message/http.ts';
import { createMemoryMessageSender } from '../src/adapters/message/memory.ts';

const ok = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  }) as unknown as Response;

const input = {
  transaction: 'trg_share',
  to: 'jay@clockworkrecruiting.com',
  data: { artifactTitle: 'Clockwork — proposal' },
  idempotencyKey: 'artifact-shared:abc:jay@clockworkrecruiting.com:viewer:initial',
};

test('brew adapter posts the payload as the trigger contract expects', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const sender = createBrewMessageSender({
    apiKey: 'brew_key',
    brandId: 'brand_1',
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return ok(202, { status: 'triggered', automationRunIds: ['run_1'] });
    }) as unknown as typeof fetch,
  });

  const result = await sender.send(input);

  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call, 'expected one request');
  assert.equal(call.url, 'https://brew.new/api/v1/automations/triggers/trg_share/fire');
  assert.equal(call.init.method, 'POST');
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer brew_key');
  assert.equal(headers['X-Brand-Id'], 'brand_1');
  assert.equal(headers['Idempotency-Key'], input.idempotencyKey);
  assert.deepEqual(JSON.parse(String(call.init.body)), {
    payload: { artifactTitle: 'Clockwork — proposal', email: 'jay@clockworkrecruiting.com' },
  });
  assert.deepEqual(result, { status: 'sent', runId: 'run_1' });
});

test('an unpublished automation is a skip, not a failure', async () => {
  const sender = createBrewMessageSender({
    apiKey: 'brew_key',
    fetch: (async () => ok(422, { error: { code: 'NO_PUBLISHED_AUTOMATION' } })) as unknown as typeof fetch,
  });
  assert.deepEqual(await sender.send(input), { status: 'skipped', reason: 'no-published-automation' });
});

test('a missing key skips loudly and touches the network zero times', async () => {
  let called = 0;
  const sender = createBrewMessageSender({
    fetch: (async () => {
      called += 1;
      return ok(202, {});
    }) as unknown as typeof fetch,
  });
  const original = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(await sender.send(input), { status: 'skipped', reason: 'no-api-key' });
  } finally {
    console.warn = original;
  }
  assert.equal(called, 0);
});

test('a provider failure throws so the caller cannot mistake it for a send', async () => {
  const sender = createBrewMessageSender({
    apiKey: 'brew_key',
    fetch: (async () => ok(403, { error: { code: 'BRAND_SCOPE_MISMATCH' } })) as unknown as typeof fetch,
  });
  await assert.rejects(() => sender.send(input), /BRAND_SCOPE_MISMATCH/);
});

test('the caller brand wins over the configured one', async () => {
  let seen: Record<string, string> = {};
  const sender = createBrewMessageSender({
    apiKey: 'brew_key',
    brandId: 'configured',
    fetch: (async (_url: string, init: RequestInit) => {
      seen = init.headers as Record<string, string>;
      return ok(202, {});
    }) as unknown as typeof fetch,
  });
  await sender.send({ ...input, brand: 'override' });
  assert.equal(seen['X-Brand-Id'], 'override');
});

test('the http adapter speaks the host contract and honours a host-side skip', async () => {
  const bodies: unknown[] = [];
  const sender = createHttpMessageSender({
    url: 'https://admin.lefthook.com/api/notify',
    token: 'svc',
    fetch: (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return ok(200, { status: 'skipped', reason: 'suppressed' });
    }) as unknown as typeof fetch,
  });

  assert.deepEqual(await sender.send({ ...input, replyTo: 'hello@lefthook.com' }), {
    status: 'skipped',
    reason: 'suppressed',
  });
  const body = bodies[0];
  assert.ok(body, 'expected one request body');
  assert.deepEqual(body, {
    transaction: 'trg_share',
    to: 'jay@clockworkrecruiting.com',
    data: { artifactTitle: 'Clockwork — proposal' },
    idempotencyKey: input.idempotencyKey,
    replyTo: 'hello@lefthook.com',
  });
});

test('the http adapter surfaces a non-2xx as a failure', async () => {
  const sender = createHttpMessageSender({
    url: 'https://host.example/notify',
    fetch: (async () => ok(500, { error: 'boom' })) as unknown as typeof fetch,
  });
  await assert.rejects(() => sender.send(input), /message endpoint failed \(500\)/);
});

test('the memory adapter records sends and can be scripted to skip', async () => {
  const sender = createMemoryMessageSender();
  sender.skipNext(1, 'no-template');
  assert.deepEqual(await sender.send(input), { status: 'skipped', reason: 'no-template' });
  assert.equal(sender.sent.length, 0);

  const sent = await sender.send(input);
  assert.equal(sent.status, 'sent');
  assert.equal(sender.sent.length, 1);
  assert.equal(sender.sent[0]?.to, input.to);
});
