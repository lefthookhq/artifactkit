/**
 * End-to-end smoke of the two features on crew/integration, against the real handler.
 * Run: npx tsx smoke.ts
 */
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { nodeRuntime } from '../src/adapters/runtime/node.ts';
import { publishArtifact, shareArtifact, type Deps } from '../src/application/artifacts.ts';
import { createApp } from '../src/http/app.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { createEventService } from '../src/application/events.ts';
import { createWebhookService } from '../src/application/webhooks.ts';
import { createMemorySubscriptionStore } from '../src/adapters/memory/subscriptions.ts';
import { createInProcessSender } from '../src/adapters/webhook/in-process.ts';
import { posthogTelemetry } from '../src/adapters/telemetry/index.ts';

const HOST = 'localhost';
const BASE = 'http://localhost:8788';

const adapter = createMemoryAdapter();
const captured: string[] = [];
const events = createEventService({
  log: adapter.events,
  clock: { now: () => new Date() },
  downstream: {
    async publish(published) {
      for (const e of published) captured.push(`${e.type}:${'version' in e ? e.version : ''}:${'channel' in e ? e.channel : ''}`);
    },
  },
});
const runtime = nodeRuntime({ secret: 'dev-secret-change-me-0123456789', events });
const webhooks = createWebhookService({
  subscriptions: createMemorySubscriptionStore(),
  log: adapter.events,
  sender: createInProcessSender({ fetch: (async () => ({ ok: true, status: 200 })) as unknown as typeof fetch }),
  runtime,
});

const deps: Deps = {
  store: adapter.store, bodies: adapter.bodies, comments: adapter.comments,
  state: adapter.state, events, webhooks, runtime,
};

// Real PostHog adapter, but pointed at a recorder so nothing leaves the machine.
const posthog: { calls: unknown[] } = { calls: [] };
const analytics = posthogTelemetry({
  apiKey: 'phc_test',
  fetchImpl: (async (_url: string, init?: { body?: string }) => {
    posthog.calls.push(JSON.parse(init?.body ?? '{}'));
    return { ok: true, status: 200 };
  }) as never,
});

const PAGE = `<!doctype html><html><head><title>Q1 plan</title></head><body><h1>Q1 plan</h1><p class="secret-marker">Three bets, one deadline.</p></body></html>`;
const published = await publishArtifact(deps, { title: 'Q1 plan', html: PAGE, owner: 'sean' });
const { token } = await shareArtifact(deps, { id: published.meta.id, by: 'sean' });

const app = createApp({
  deps,
  auth: anonymousAuth('sean'),
  artifactsHost: HOST,
  frameAncestors: [],
  baseUrl: BASE,
  gate: { enabled: true, leads: adapter.leads, analytics, passTtlSeconds: 3600 },
});

const get = (path: string, cookie?: string) => app(new Request(BASE + path, { headers: cookie ? { cookie } : {} }));

// 1. pre-gate: gate page, no artifact content
const gateRes = await get(`/s/${token}`);
const gateHtml = await gateRes.text();
console.log('1. pre-gate status', gateRes.status, '| contains artifact body:', gateHtml.includes('secret-marker'), '| has email field:', gateHtml.includes('type="email"'), '| csp:', gateRes.headers.get('content-security-policy'));

// 2. post the email
const postRes = await app(new Request(BASE + `/s/${token}`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: 'email=reader%40example.com',
}));
const setCookie = postRes.headers.get('set-cookie') ?? '';
console.log('2. post status', postRes.status, '| location', postRes.headers.get('location'), '| cookie', setCookie.split(';')[0]);
const pass = setCookie.split(';')[0];
console.log('   leads stored:', await adapter.leads.count(published.meta.id), '| analytics calls:', JSON.stringify(posthog.calls));

// 3. with the pass: the artifact, and a view event
const before = captured.length;
const okRes = await get(`/s/${token}`, pass);
const okHtml = await okRes.text();
console.log('3. with pass status', okRes.status, '| artifact served:', okHtml.includes('secret-marker'), '| cache-control', okRes.headers.get('cache-control'));

// 4. HEAD records nothing
await app(new Request(BASE + `/s/${token}`, { method: 'HEAD', headers: { cookie: pass } }));
console.log('4. events:', captured.slice(before), '| second post of same email duplicates lead?', await (async () => {
  await app(new Request(BASE + `/s/${token}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=reader%40example.com' }));
  return await adapter.leads.count(published.meta.id);
})());

// 5. a tampered pass is refused
const tampered = pass.slice(0, -2) + 'xx';
const bad = await get(`/s/${token}`, tampered);
const badHtml = await bad.text();
console.log('5. tampered pass status', bad.status, '| served artifact:', badHtml.includes('secret-marker'));

// 6. staff view is never gated
const staff = await get(`/v/${published.meta.id}`);
const staffHtml = await staff.text();
console.log('6. staff view status', staff.status, '| artifact served:', staffHtml.includes('secret-marker'));