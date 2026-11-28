/**
 * Webhooks: the URL rules, the filter, the drain, the retry schedule, and the two senders.
 *
 * The parts worth pinning are the ones that fail quietly in production: a filtered event that never
 * advances the cursor (re-read forever), a failure that advances it anyway (event lost), a retry that
 * fires before its backoff, and a signature that does not cover what was actually sent.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { createMemoryEventLog } from '../src/adapters/memory/events.ts';
import { createMemorySubscriptionStore } from '../src/adapters/memory/subscriptions.ts';
import { createWebhookService, deliveryIdFor } from '../src/application/webhooks.ts';
import { createInProcessSender } from '../src/adapters/webhook/in-process.ts';
import { createSvixSender } from '../src/adapters/webhook/svix.ts';
import { assertKinds, assertPublicHttpsUrl, backoffSeconds, kindOf, matches, signatureBase, type Subscription } from '../src/domain/webhook.ts';
import type { ArtifactEvent } from '../src/domain/artifact/artifact.ts';

let now = new Date('2026-11-27T12:00:00.000Z');
const clock = { now: () => now };
const ids = { artifactId: () => 'art_x' as never, threadId: () => 'th_x' as never, shareToken: () => 'token-abcdefghijklmnopqrstuvwx' };

const published = (id: string): ArtifactEvent => ({ type: 'artifact.published', id, version: 1, by: 'p1' }) as ArtifactEvent;
const shared = (id: string): ArtifactEvent => ({ type: 'artifact.shared', id, by: 'p1' }) as ArtifactEvent;

function harness(options: { maxAttempts?: number; disableAfter?: number; sender?: ReturnType<typeof createInProcessSender> } = {}) {
  const log = createMemoryEventLog();
  const subscriptions = createMemorySubscriptionStore();
  const sent: { url: string; body: string; kind: string; secret: string }[] = [];
  const sender =
    options.sender ??
    createInProcessSender({
      fetch: (async (url: string, init: { body: string; headers: Record<string, string> }) => {
        sent.push({ url: String(url), body: init.body, kind: init.headers['x-artifactkit-event'] ?? '', secret: 'test' });
        return { ok: true, status: 200 } as Response;
      }) as unknown as typeof fetch,
    });

  const service = createWebhookService({
    subscriptions,
    log,
    sender,
    runtime: { ...clock, ids },
    ...(options.maxAttempts ? { maxAttempts: options.maxAttempts } : {}),
    ...(options.disableAfter ? { disableAfter: options.disableAfter } : {}),
  });
  return { log, subscriptions, sender, service, sent };
}

describe('webhook domain', () => {
  it('only accepts public https URLs', () => {
    assert.equal(assertPublicHttpsUrl('https://example.com/hooks'), 'https://example.com/hooks');
    for (const bad of [
      'http://example.com/hooks',
      'https://localhost/hooks',
      'https://127.0.0.1/hooks',
      'https://10.0.0.5/hooks',
      'https://192.168.1.4/hooks',
      'https://172.16.0.9/hooks',
      'https://169.254.169.254/latest/meta-data',
      'https://user:pass@example.com/hooks',
      'not-a-url',
    ]) {
      assert.throws(() => assertPublicHttpsUrl(bad), /subscription URL/, bad);
    }
  });

  it('rejects an unknown event kind instead of silently ignoring it', () => {
    assert.deepEqual(assertKinds(['artifact.updated']), ['artifact.updated']);
    assert.deepEqual(assertKinds(undefined), []);
    assert.throws(() => assertKinds(['artifact.typo']), /Unknown event kind/);
  });

  it('maps a domain event to the catalogue name a consumer subscribes to', () => {
    assert.equal(kindOf(published('a')), 'artifact.version.published');
    assert.equal(kindOf(shared('a')), 'artifact.share.created');
  });

  it('filters on kinds and artifacts, and an empty list means everything', () => {
    const base: Subscription = {
      id: 'sub_1',
      ownerId: 'p1',
      url: 'https://example.com',
      secret: 's',
      kinds: [],
      artifactIds: [],
      active: true,
      cursor: 0,
      createdAt: '2026-11-27T12:00:00.000Z',
      consecutiveFailures: 0,
    };
    assert.equal(matches(base, 'art_1', 'artifact.updated'), true);
    assert.equal(matches({ ...base, kinds: ['artifact.updated'] }, 'art_1', 'artifact.updated'), true);
    assert.equal(matches({ ...base, kinds: ['artifact.updated'] }, 'art_1', 'artifact.deleted'), false);
    assert.equal(matches({ ...base, artifactIds: ['art_9'] }, 'art_1', 'artifact.updated'), false);
  });

  it('backs off further on every attempt, and repeats the last step after that', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(backoffSeconds), [10, 60, 300, 1800, 7200, 7200, 7200]);
  });

  it('signs the timestamp with the body, so a captured body cannot be replayed', () => {
    assert.equal(signatureBase(1700000000, '{"a":1}'), '1700000000.{"a":1}');
  });
});

describe('webhook service', () => {
  it('creates a subscription with a secret, and shows it once', async () => {
    const { service } = harness();
    const created = await service.create({ ownerId: 'p1', url: 'https://example.com/hooks', kinds: ['artifact.updated'] });
    assert.match(created.secret, /^whsec_[0-9a-f]{64}$/);
    assert.equal(created.cursor, 0);
    assert.deepEqual(created.kinds, ['artifact.updated']);
    assert.equal((await service.list('p1')).length, 1);
    assert.equal((await service.list('p2')).length, 0);
  });

  it('refuses another owner’s subscription as not found, not forbidden', async () => {
    const { service } = harness();
    const created = await service.create({ ownerId: 'p1', url: 'https://example.com/hooks' });
    await assert.rejects(() => service.rotate(created.id, 'p2'), (error: { code?: string }) => error.code === 'not_found');
    await assert.rejects(() => service.remove(created.id, 'p2'), (error: { code?: string }) => error.code === 'not_found');
  });

  it('rotates the secret without touching the cursor', async () => {
    const { service, log } = harness();
    const created = await service.create({ ownerId: 'p1', url: 'https://example.com/hooks' });
    await log.append([{ artifactId: 'art_1', event: published('art_1'), at: now.toISOString() }]);
    await service.drain({ ownerId: 'p1' });

    const rotated = await service.rotate(created.id, 'p1');
    assert.notEqual(rotated.secret, created.secret);
    assert.equal(rotated.cursor, 1);
  });

  it('delivers matching events, skips filtered ones, and advances the cursor either way', async () => {
    const { service, log, sent } = harness();
    await service.create({ ownerId: 'p1', url: 'https://example.com/hooks', kinds: ['artifact.version.published'] });
    await log.append([{ artifactId: 'art_1', event: published('art_1'), at: now.toISOString() }]);
    await log.append([{ artifactId: 'art_1', event: shared('art_1'), at: now.toISOString() }]);

    const result = await service.drain({ ownerId: 'p1' });
    assert.equal(result.delivered, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.kind, 'artifact.version.published');

    const subscription = (await service.list('p1'))[0]!;
    assert.equal(subscription.cursor, 2, 'the skipped share event must still move the cursor');

    // Re-draining delivers nothing: the cursor is past both records.
    assert.equal((await service.drain({ ownerId: 'p1' })).delivered, 0);
  });

  it('sends a signed body with the delivery id a consumer dedupes on', async () => {
    const seen: { headers: Record<string, string>; body: string; url: string }[] = [];
    const sender = createInProcessSender({
      now: () => 1_700_000_000_000,
      fetch: (async (url: string, init: { body: string; headers: Record<string, string> }) => {
        seen.push({ url: String(url), body: init.body, headers: init.headers });
        return { ok: true, status: 200 } as Response;
      }) as unknown as typeof fetch,
    });
    const { service, log } = harness({ sender });
    const created = await service.create({ ownerId: 'p1', url: 'https://example.com/hooks' });
    await log.append([{ artifactId: 'art_1', event: published('art_1'), at: now.toISOString() }]);
    await service.drain({ ownerId: 'p1' });

    const delivery = seen[0]!;
    const expected = createHmac('sha256', created.secret)
      .update(signatureBase(1_700_000_000, delivery.body))
      .digest('hex');
    assert.equal(delivery.headers['x-artifactkit-signature'], `sha256=${expected}`);
    assert.equal(delivery.headers['x-artifactkit-delivery'], deliveryIdFor(created.id, 1));
    assert.equal(JSON.parse(delivery.body).kind, 'artifact.version.published');
    assert.equal(JSON.parse(delivery.body).id, deliveryIdFor(created.id, 1));
  });

  it('retries on a schedule rather than on the next drain, and dead-letters at the limit', async () => {
    let failures = 0;
    const sender = createInProcessSender({
      fetch: (async () => {
        failures += 1;
        return { ok: false, status: 500 } as Response;
      }) as unknown as typeof fetch,
    });
    const { service, log, subscriptions } = harness({ sender, maxAttempts: 3 });
    const created = await service.create({ ownerId: 'p1', url: 'https://example.com/hooks' });
    await log.append([{ artifactId: 'art_1', event: published('art_1'), at: now.toISOString() }]);

    // Attempt 1 fails: a pending retry is recorded, and the cursor does NOT move past the event.
    await service.drain({ ownerId: 'p1' });
    let current = (await subscriptions.get(created.id))!;
    assert.equal(failures, 1);
    assert.equal(current.pending?.attempts, 1);
    assert.equal(current.cursor, 0);
    assert.ok(new Date(current.pending!.nextAttemptAt).getTime() > now.getTime());

    // A drain before the backoff has elapsed must not attempt again.
    await service.drain({ ownerId: 'p1' });
    assert.equal(failures, 1);

    // After the wait: attempt 2 fails, attempt 3 at the higher backoff.
    now = new Date(now.getTime() + 11_000);
    await service.drain({ ownerId: 'p1' });
    assert.equal(failures, 2);
    now = new Date(now.getTime() + 61_000);
    await service.drain({ ownerId: 'p1' });
    assert.equal(failures, 3);

    current = (await subscriptions.get(created.id))!;
    assert.equal(current.pending, undefined, 'a dead letter clears the pending attempt');
    assert.equal(current.cursor, 1, 'and only then does the cursor move past it');
    assert.equal(current.consecutiveFailures, 1);
    assert.equal((await service.deadLetters(created.id, 'p1')).length, 1);
    assert.equal((await service.deadLetters(created.id, 'p1'))[0]?.attempts, 3, 'the final attempt is recorded');
  });

  it('disables a subscription that keeps dead-lettering', async () => {
    const sender = createInProcessSender({
      fetch: (async () => ({ ok: false, status: 500 }) as Response) as unknown as typeof fetch,
    });
    const { service, log, subscriptions } = harness({ sender, maxAttempts: 1, disableAfter: 2 });
    const created = await service.create({ ownerId: 'p1', url: 'https://example.com/hooks' });
    await log.append([
      { artifactId: 'art_1', event: published('art_1'), at: now.toISOString() },
      { artifactId: 'art_1', event: published('art_1'), at: now.toISOString() },
    ]);

    await service.drain({ ownerId: 'p1' });
    await service.drain({ ownerId: 'p1' });
    const current = (await subscriptions.get(created.id))!;
    assert.equal(current.active, false);
    assert.equal(current.consecutiveFailures, 2);
    assert.equal((await service.deadLetters(created.id, 'p1')).length, 2);

    // A disabled subscription is not even looked at.
    assert.equal((await service.drain({ ownerId: 'p1' })).subscriptions, 1);
    assert.equal((await service.drain({ ownerId: 'p1' })).delivered, 0);
  });

  it('treats a redirect as a failed attempt, not a delivery', async () => {
    const sender = createInProcessSender({
      fetch: (async () => ({ ok: false, status: 302 }) as Response) as unknown as typeof fetch,
    });
    const { service, log } = harness({ sender, maxAttempts: 2 });
    await service.create({ ownerId: 'p1', url: 'https://example.com/hooks' });
    await log.append([{ artifactId: 'art_1', event: published('art_1'), at: now.toISOString() }]);
    const result = await service.drain({ ownerId: 'p1' });
    assert.equal(result.delivered, 0);
    assert.equal(result.retrying, 1);
  });
});

describe('svix sender', () => {
  it('provisions one endpoint per subscription, then sends with our delivery id', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const sender = createSvixSender({
      apiKey: 'test-key',
      fetch: (async (url: string, init: { body?: string }) => {
        calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
        return { ok: true, status: 200 } as Response;
      }) as unknown as typeof fetch,
    });

    const first = await sender.send({
      subscriptionId: 'sub_abc',
      url: 'https://example.com/hooks',
      secret: 'unused-by-svix',
      kind: 'artifact.updated',
      deliveryId: 'evt_abc_1',
      seq: 1,
      body: '{"id":"evt_abc_1"}',
    });
    assert.equal(first.ok, true);
    assert.equal(calls.length, 2, 'endpoint create + message');
    assert.match(calls[0]!.url, /\/endpoint$/);

    const second = await sender.send({
      subscriptionId: 'sub_abc',
      url: 'https://example.com/hooks',
      secret: 'unused-by-svix',
      kind: 'artifact.updated',
      deliveryId: 'evt_abc_2',
      seq: 2,
      body: '{"id":"evt_abc_2"}',
    });
    assert.equal(second.ok, true);
    assert.equal(calls.length, 3, 'no second endpoint for the same subscription');
    assert.equal((calls[2]!.body as { eventType: string }).eventType, 'artifactkit.artifact.updated');
    assert.equal((calls[2]!.body as { eventId: string }).eventId, 'evt_abc_2');
  });

  it('reports a svix failure as a failed attempt so the drain retries', async () => {
    const sender = createSvixSender({
      apiKey: 'test-key',
      fetch: (async (url: string) =>
        String(url).endsWith('/endpoint')
          ? ({ ok: true, status: 201 } as Response)
          : ({ ok: false, status: 503 } as Response)) as unknown as typeof fetch,
    });
    const result = await sender.send({
      subscriptionId: 'sub_x',
      url: 'https://example.com/hooks',
      secret: 's',
      kind: 'artifact.updated',
      deliveryId: 'evt_x_1',
      seq: 1,
      body: '{}',
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /svix send failed: 503/);
  });
});

const url = process.env.ARTIFACTKIT_TEST_DATABASE_URL;
if (url) {
  const require = createRequire(import.meta.url);
  const { Pool } = require('pg') as {
    Pool: new (options: { connectionString: string }) => {
      query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
      end(): Promise<void>;
    };
  };
  const { createPostgresSubscriptionStore, SUBSCRIPTIONS_SCHEMA_SQL } = await import('../src/adapters/postgres/subscriptions.ts');
  const pool = new Pool({ connectionString: url });
  const store = createPostgresSubscriptionStore(pool as unknown as Parameters<typeof createPostgresSubscriptionStore>[0]);

  describe('subscription store (postgres)', () => {
    it('applies its schema twice, then round-trips a subscription', async () => {
      await pool.query(SUBSCRIPTIONS_SCHEMA_SQL);
      await pool.query(SUBSCRIPTIONS_SCHEMA_SQL);
      await pool.query('truncate artifact_subscriptions, artifact_dead_letters');

      await store.put({
        id: 'sub_pg',
        ownerId: 'p1',
        url: 'https://example.com/hooks',
        secret: 'whsec_x',
        kinds: ['artifact.updated'],
        artifactIds: ['art_1'],
        active: true,
        cursor: 0,
        createdAt: '2026-11-27T12:00:00.000Z',
        consecutiveFailures: 0,
      });

      const read = await store.get('sub_pg');
      assert.equal(read?.ownerId, 'p1');
      assert.deepEqual(read?.kinds, ['artifact.updated']);
      assert.equal((await store.list('p1')).length, 1);
      assert.equal((await store.list('p2')).length, 0);
    });

    it('advances cursor and pending without losing the rest, and records dead letters', async () => {
      await store.advance('sub_pg', { cursor: 7 });
      await store.advance('sub_pg', {
        pending: { seq: 8, artifactId: 'art_1', attempts: 2, nextAttemptAt: '2026-11-27T13:00:00.000Z', lastError: 'boom' },
      });
      let read = (await store.get('sub_pg'))!;
      assert.equal(read.cursor, 7);
      assert.equal(read.pending?.attempts, 2);

      await store.advance('sub_pg', { pending: null, consecutiveFailures: 1 });
      read = (await store.get('sub_pg'))!;
      assert.equal(read.pending, undefined);
      assert.equal(read.consecutiveFailures, 1);

      await store.deadLetter({ subscriptionId: 'sub_pg', seq: 8, kind: 'artifact.version.published', attempts: 6, lastError: 'boom', at: '2026-11-27T13:00:00.000Z' });
      assert.equal((await store.deadLetters('sub_pg')).length, 1);
    });

    it('lists only active subscriptions for a drain, and removes cleanly', async () => {
      await store.put({
        id: 'sub_pg_off',
        ownerId: 'p1',
        url: 'https://example.com/off',
        secret: 'whsec_y',
        kinds: [],
        artifactIds: [],
        active: false,
        cursor: 0,
        createdAt: '2026-11-27T12:00:00.000Z',
        consecutiveFailures: 0,
      });
      const active = await store.listAll();
      assert.deepEqual(active.map((subscription) => subscription.id), ['sub_pg']);

      assert.equal(await store.remove('sub_pg'), true);
      assert.equal(await store.get('sub_pg'), null);
      assert.deepEqual(await store.deadLetters('sub_pg'), []);
    });
  });
}

describe('comment events', () => {
  it('reach a subscriber filtered on comment.created', async () => {
    const { memoryHarness } = await import('./helpers.ts');
  const { publishArtifact } = await import('../src/application/artifacts.ts');
  const { openThread, replyToThread } = await import('../src/application/comments.ts');

  const { deps, deliveries } = await memoryHarness();
  const webhooks = deps.webhooks as NonNullable<typeof deps.webhooks>;
  await webhooks.create({ ownerId: 'sean', url: 'https://example.com/hooks', kinds: ['comment.created'] });

  const created = await publishArtifact(deps, {
    title: 'T',
    html: '<!doctype html><html><body><p>x</p></body></html>',
    owner: 'sean',
  });
  const thread = await openThread(deps, {
    artifactId: created.meta.id,
    anchorId: null,
    anchorText: null,
    version: 1,
    authorId: 'sean',
    authorName: 'Sean',
    body: 'first',
  });
  await replyToThread(deps, { threadId: thread.id, authorId: 'sean', authorName: 'Sean', body: 'second' });

  // The thread creation is filtered out by `kinds`; the reply is delivered.
    const result = (await webhooks.drain({ ownerId: 'sean' })) as { delivered: number };
    assert.equal(result.delivered, 1);
    assert.equal(deliveries[0]?.kind, 'comment.created');
    assert.equal(JSON.parse(deliveries[0]!.body).data.threadId, thread.id);
  });
});
