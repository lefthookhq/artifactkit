/**
 * ADR 0011, PR 2: the URL builder, `describe`, `responses`, the opt-in result fields and the owner
 * organisation. Everything here is default-off, so the first block proves that a mount that opts into
 * nothing answers exactly what it answered before.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createArtifactTools, defaultUrlBuilder, type ToolOptions, type ToolResult } from '../src/mcp/tools.ts';
import { anonymousAuth, type AuthPolicy } from '../src/mcp/auth.ts';
import { DomainError } from '../src/domain/errors.ts';
import { createMemoryAdapter, createMemoryTicketLedger } from '../src/adapters/memory/index.ts';
import { createFsAdapter } from '../src/adapters/fs/index.ts';
import { createKvAdapter } from '../src/adapters/cloudflare/kv.ts';
import { createPostgresAdapter } from '../src/adapters/postgres/index.ts';
import { createSupabaseAdapter } from '../src/adapters/supabase/index.ts';
import { nodeRuntime } from '../src/adapters/runtime/node.ts';
import { getArtifact, listArtifacts, publishArtifact, updateArtifact, type Deps } from '../src/application/artifacts.ts';
import { redeemUpload } from '../src/application/upload.ts';
import type { ArtifactStore } from '../src/ports/index.ts';
import { fakeKv, freshPglite, freshSupabaseDb, memoryHarness, PAGE } from './helpers.ts';
import { runScenario, scenarioDeps } from './mcp-baseline-scenario.ts';

const body = (result: ToolResult) => JSON.parse(result.content[0]!.text);
const alex = anonymousAuth('alex');
const BASE = 'https://kit.example';

const mount = async (options: Partial<ToolOptions> = {}) => {
  const harness = await memoryHarness();
  const deps: Deps = { ...harness.deps, caps: { ...harness.deps.caps, tickets: createMemoryTicketLedger() } };
  return { deps, tools: createArtifactTools(deps, { auth: alex, baseUrl: BASE, ...options }) };
};

/* ── default-off: byte for byte ────────────────────────────────────────── */

const baseline = JSON.parse(readFileSync(new URL('./fixtures/mcp-default-baseline.json', import.meta.url), 'utf8'));

test('a mount that opts into nothing answers exactly the recorded pre-change output', async () => {
  assert.deepEqual(await runScenario(), baseline);
});

test('passing the defaults explicitly changes nothing either', async () => {
  const explicit = await runScenario({
    urls: defaultUrlBuilder(BASE),
    responses: {},
    describe: (spec) => spec,
    resultFields: {},
  });
  assert.deepEqual(explicit, baseline);
  // And the same bytes, not merely the same structure.
  assert.equal(JSON.stringify(explicit), JSON.stringify(baseline));
});

test('the default URL builder is the routes the kit always used', () => {
  const urls = defaultUrlBuilder(`${BASE}/`);
  assert.equal(urls.view('art_x'), `${BASE}/v/art_x`);
  assert.equal(urls.view('art_x', 3), `${BASE}/v/art_x?v=3`);
  assert.equal(urls.share('tok'), `${BASE}/s/tok`);
  assert.equal(urls.upload('new', 'ut1.abc'), `${BASE}/api/artifacts/new/upload/ut1.abc`);
  assert.equal(defaultUrlBuilder().view('art_x'), '/v/art_x');
});

/* ── urls ──────────────────────────────────────────────────────────────── */

test('a custom UrlBuilder moves url, shareUrl, the upload URL and the viewer URL', async () => {
  const seen: string[] = [];
  const { tools } = await mount({
    resultFields: { viewerUrl: true },
    urls: {
      view: (id, version) => { seen.push(`view:${id}:${version}`); return `https://viewer.example/open/${id}`; },
      share: (token) => `https://public.example/a/${token}`,
      upload: (scope, ticket) => `https://up.example/${scope}/${encodeURIComponent(ticket)}`,
    },
  });
  const published = body(await tools.call('artifact_publish', { title: 'T', html: PAGE }));
  assert.equal(published.url, `https://viewer.example/open/${published.id}`);
  assert.equal(published.viewerUrl, published.url);
  assert.equal(published.shareUrl, null);

  const shared = body(await tools.call('artifact_share', { id: published.id }));
  assert.match(shared.shareUrl, /^https:\/\/public\.example\/a\/[a-z0-9]+$/);
  const got = body(await tools.call('artifact_get', { id: published.id }));
  assert.equal(got.shareUrl, shared.shareUrl);
  assert.equal(got.url, published.url);
  const listed = body(await tools.call('artifact_list', {}));
  assert.equal(listed.artifacts[0].shareUrl, shared.shareUrl);
  assert.equal(listed.artifacts[0].viewerUrl, published.url);
  const unshared = body(await tools.call('artifact_unshare', { id: published.id }));
  assert.equal(unshared.shareUrl, null);
  assert.equal(unshared.url, published.url);

  const upload = body(await tools.call('artifact_upload_url', { operation: 'publish', title: 'Big' }));
  assert.match(upload.url, /^https:\/\/up\.example\/new\/ut1\./);
  assert.ok(seen.every((s) => s.endsWith(':undefined')), 'tools never ask for a versioned view link by default');
});

test('a partial UrlBuilder keeps the defaults for what it does not override', async () => {
  const { tools } = await mount({ urls: { share: (t) => `https://s.example/${t}` } });
  const published = body(await tools.call('artifact_publish', { title: 'T', html: PAGE }));
  assert.equal(published.url, `${BASE}/v/${published.id}`);
  assert.match(body(await tools.call('artifact_share', { id: published.id })).shareUrl, /^https:\/\/s\.example\//);
  assert.match(body(await tools.call('artifact_upload_url', { operation: 'publish', title: 'x' })).url, new RegExp(`^${BASE}/api/artifacts/new/upload/`));
});

/* ── describe ──────────────────────────────────────────────────────────── */

test('describe overrides the description of one tool and leaves the rest alone', async () => {
  const plain = (await mount()).tools.specs;
  const { tools } = await mount({
    describe: (spec) => (spec.name === 'artifact_share' ? { ...spec, description: `${spec.description} Links expire never.` } : spec),
  });
  const changed = tools.specs.filter((s, i) => JSON.stringify(s) !== JSON.stringify(plain[i]));
  assert.deepEqual(changed.map((s) => s.name), ['artifact_share']);
  assert.match(changed[0]!.description, /Links expire never\.$/);
});

test('describe can trim a schema property, and it sees every listed tool exactly once', async () => {
  const visited: string[] = [];
  const { tools } = await mount({
    only: ['artifact_publish', 'artifact_get'],
    describe: (spec) => {
      visited.push(spec.name);
      if (spec.name !== 'artifact_publish') return spec;
      const { capabilities: _c, contract: _k, ...properties } = (spec.inputSchema as { properties: Record<string, unknown> }).properties;
      return { ...spec, inputSchema: { ...spec.inputSchema, properties } };
    },
  });
  assert.deepEqual(visited.sort(), ['artifact_get', 'artifact_publish']);
  const props = (tools.specs.find((s) => s.name === 'artifact_publish')!.inputSchema as { properties: Record<string, unknown> }).properties;
  assert.equal('capabilities' in props, false);
  assert.equal('html' in props, true);
});

test('describe may edit a spec in place without changing any other mount', async () => {
  const before = JSON.stringify((await mount()).tools.specs);
  const trimmed = await mount({
    describe: (spec) => {
      if (spec.name === 'artifact_publish') {
        delete (spec.inputSchema as { properties: Record<string, unknown> }).properties.html;
        (spec as { description: string }).description = 'edited in place';
      }
      return spec;
    },
  });
  const publish = trimmed.tools.specs.find((s) => s.name === 'artifact_publish')!;
  assert.equal(publish.description, 'edited in place');
  assert.equal('html' in (publish.inputSchema as { properties: Record<string, unknown> }).properties, false);
  // A mount created before and after is untouched.
  assert.equal(JSON.stringify((await mount()).tools.specs), before);
});

test('describe may not rename a tool', async () => {
  await assert.rejects(
    async () => mount({ describe: (spec) => ({ ...spec, name: `${spec.name}_x` }) }),
    /must not rename a tool/,
  );
});

/* ── responses.success ─────────────────────────────────────────────────── */

test('responses.success sees every successful call and its payload is what is serialised', async () => {
  const calls: { tool: string; meta: string | undefined; principal: string }[] = [];
  const { tools } = await mount({
    responses: {
      success: ({ tool, payload, meta, principal, args }) => {
        calls.push({ tool, meta: meta?.id, principal: principal.id });
        assert.ok(args && typeof args === 'object');
        return { ...payload, decorated: tool };
      },
    },
  });
  const published = body(await tools.call('artifact_publish', { title: 'T', html: PAGE }));
  const id = published.id as string;
  const results = [
    await tools.call('artifact_publish', { title: 'T2', html: PAGE }),
    await tools.call('artifact_get', { id }),
    await tools.call('artifact_update', { id, expectedVersion: 1, title: 'T3' }),
    await tools.call('artifact_list', {}),
    await tools.call('artifact_share', { id }),
    await tools.call('artifact_unshare', { id }),
    await tools.call('artifact_comments', { id }),
    await tools.call('artifact_review', { id }),
    await tools.call('webhook_list', {}),
    await tools.call('artifact_search', { query: 'Hello' }),
    await tools.call('artifact_delete', { id }),
  ];
  for (const result of results) {
    assert.equal(result.isError, undefined, result.content[0]!.text);
    assert.match(body(result).decorated, /^(artifact|webhook)_/);
  }
  assert.equal(published.decorated, 'artifact_publish');
  // Tools that already return structuredContent carry the decorated payload there too.
  assert.equal((results[6]!.structuredContent as { decorated?: string }).decorated, 'artifact_comments');
  assert.equal((results[7]!.structuredContent as { decorated?: string }).decorated, 'artifact_review');
  assert.deepEqual(calls.map((c) => c.principal), calls.map(() => 'alex'));
  assert.equal(calls.find((c) => c.tool === 'artifact_get')?.meta, id);
  assert.equal(calls.find((c) => c.tool === 'artifact_share')?.meta, id);
  assert.equal(calls.find((c) => c.tool === 'artifact_list')?.meta, undefined);
});

test('responses.success can be async, and a throw from it is answered as a failure', async () => {
  const { tools } = await mount({
    responses: {
      success: async ({ payload }) => ({ ...payload, late: true }),
    },
  });
  assert.equal(body(await tools.call('artifact_list', {})).late, true);

  const failing = await mount({
    responses: { success: () => { throw new DomainError('forbidden', 'host said no'); } },
  });
  const result = await failing.tools.call('artifact_list', {});
  assert.equal(result.isError, true);
  assert.equal(body(result).error, 'forbidden');
  assert.equal(body(result).message, 'host said no');
});

/* ── responses.failure ─────────────────────────────────────────────────── */

test('responses.failure sees every failure, and undefined keeps the kit’s own answer', async () => {
  const seen: { tool: string; code: string }[] = [];
  const withHook = await mount({ responses: { failure: ({ tool, code }) => { seen.push({ tool, code }); return undefined; } } });
  const without = await mount();
  const sample = async (t: typeof withHook.tools) => [
    await t.call('artifact_nope', {}),
    await t.call('artifact_get', { id: 'art_0000000000000099' }),
    await t.call('artifact_publish', { title: '', html: PAGE }),
  ];
  assert.deepEqual(await sample(withHook.tools), await sample(without.tools));
  assert.deepEqual(seen, [
    { tool: 'artifact_nope', code: 'invalid' },
    { tool: 'artifact_get', code: 'not_found' },
    { tool: 'artifact_publish', code: 'invalid' },
  ]);
});

test('responses.failure can answer with its own result', async () => {
  const { tools } = await mount({
    responses: {
      failure: ({ code, error }) => ({
        isError: true,
        content: [{ type: 'text', text: `host:${code}:${error instanceof Error ? error.message : ''}` }],
      }),
    },
  });
  const result = await tools.call('artifact_get', { id: 'art_0000000000000099' });
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /^host:not_found:/);
});

test('responses.failure may throw a host error and it propagates out of call() untouched', async () => {
  class HostWireError extends Error {
    constructor(readonly wireCode: number, message: string) { super(message); }
  }
  const { tools } = await mount({
    responses: { failure: ({ code, error }) => { throw new HostWireError(code === 'not_found' ? 404 : 500, String(error)); } },
  });
  await assert.rejects(
    () => tools.call('artifact_get', { id: 'art_0000000000000099' }),
    (error: unknown) => error instanceof HostWireError && error.wireCode === 404,
  );
  // Successes never reach the failure hook.
  assert.equal((await tools.call('artifact_list', {})).isError, undefined);
});

test('an auth failure goes through responses.failure too', async () => {
  const denied: AuthPolicy = { name: 'delegated', authenticate: async () => { throw new DomainError('forbidden', 'no session'); } };
  const { deps } = await memoryHarness();
  const codes: string[] = [];
  const t = createArtifactTools(deps, { auth: denied, responses: { failure: ({ code }) => { codes.push(code); return undefined; } } });
  assert.equal((await t.call('artifact_list', {})).isError, true);
  assert.deepEqual(codes, ['forbidden']);
});

/* ── additive result fields ────────────────────────────────────────────── */

test('created, revoked, bytes and viewerUrl appear only when requested', async () => {
  const off = await mount();
  const on = await mount({ resultFields: { created: true, revoked: true, bytes: true, viewerUrl: true } });

  const offPub = body(await off.tools.call('artifact_publish', { title: 'T', html: PAGE }));
  for (const key of ['bytes', 'viewerUrl', 'created', 'revoked']) assert.equal(key in offPub, false);
  const offShare = body(await off.tools.call('artifact_share', { id: offPub.id }));
  assert.deepEqual(Object.keys(offShare), ['id', 'shareUrl', 'passwordProtected']);
  assert.equal('revoked' in body(await off.tools.call('artifact_unshare', { id: offPub.id })), false);

  const pub = body(await on.tools.call('artifact_publish', { title: 'T', html: PAGE }));
  assert.equal(pub.bytes, Buffer.byteLength(PAGE));
  assert.equal(pub.viewerUrl, pub.url);
  const first = body(await on.tools.call('artifact_share', { id: pub.id }));
  const again = body(await on.tools.call('artifact_share', { id: pub.id }));
  const rotated = body(await on.tools.call('artifact_share', { id: pub.id, rotate: true }));
  assert.deepEqual([first.created, again.created, rotated.created], [true, false, true]);
  assert.equal(first.shareUrl, again.shareUrl);
  assert.notEqual(first.shareUrl, rotated.shareUrl);
  const killed = body(await on.tools.call('artifact_unshare', { id: pub.id }));
  const killedAgain = body(await on.tools.call('artifact_unshare', { id: pub.id }));
  assert.deepEqual([killed.revoked, killedAgain.revoked], [true, false]);

  const updated = body(await on.tools.call('artifact_update', { id: pub.id, expectedVersion: 1, html: `${PAGE}<!-- more -->` }));
  assert.equal(updated.bytes, Buffer.byteLength(`${PAGE}<!-- more -->`));
  assert.equal(body(await on.tools.call('artifact_get', { id: pub.id })).bytes, updated.bytes);
});

/* ── owner organisation ────────────────────────────────────────────────── */

const withOrg = (org: string | undefined): AuthPolicy => ({
  name: 'delegated',
  authenticate: async () => ({ id: 'alex', ...(org === undefined ? {} : { org }) }),
});

type OrgStore = { name: string; make: (keepsOwnerOrg: boolean) => Promise<{ deps: Deps; store: ArtifactStore }> };

const runtime = () => nodeRuntime({ secret: 'test-secret-value-0123456789' });

const stores: OrgStore[] = [
  {
    name: 'memory',
    make: async (keepsOwnerOrg) => {
      const a = createMemoryAdapter({ keepsOwnerOrg });
      return { store: a.store, deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } };
    },
  },
  {
    name: 'fs',
    make: async (keepsOwnerOrg) => {
      const a = createFsAdapter(await mkdtemp(join(tmpdir(), 'artifactkit-org-')), { keepsOwnerOrg });
      return { store: a.store, deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } };
    },
  },
  {
    name: 'cloudflare-kv',
    make: async (keepsOwnerOrg) => {
      const a = createKvAdapter(fakeKv(), { keepsOwnerOrg });
      return { store: a.store, deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } };
    },
  },
  {
    name: 'postgres (pglite)',
    make: async (keepsOwnerOrg) => {
      const { pool } = await freshPglite();
      const a = createPostgresAdapter(pool, { keepsOwnerOrg });
      return { store: a.store, deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } };
    },
  },
  {
    name: 'postgres (pglite, own schema)',
    make: async (keepsOwnerOrg) => {
      const { pool } = await freshPglite('artifactkit');
      const a = createPostgresAdapter(pool, { schema: 'artifactkit', keepsOwnerOrg });
      return { store: a.store, deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } };
    },
  },
  {
    name: 'supabase',
    make: async (keepsOwnerOrg) => {
      const { client } = await freshSupabaseDb();
      const a = createSupabaseAdapter(client, { keepsOwnerOrg });
      return { store: a.store, deps: { store: a.store, bodies: a.bodies, comments: a.comments, runtime: runtime() } };
    },
  },
];

for (const { name, make } of stores) {
  test(`[${name}] ownerOrg round-trips through publish, update, get and list when the store keeps it`, async () => {
    const { deps, store } = await make(true);
    assert.equal(store.capabilities.keepsOwnerOrg, true);
    const tools = createArtifactTools(deps, { auth: withOrg('acme') });

    const id = body(await tools.call('artifact_publish', { title: 'T', html: PAGE })).id as string;
    assert.equal((await store.get(id as never))?.ownerOrg, 'acme');

    await updateArtifact(deps, { id, by: 'alex', expectedVersion: 1, title: 'T2' });
    const afterUpdate = await getArtifact(deps, id);
    assert.equal(afterUpdate.meta.version, 1, 'a rename is a metadata-only commit');
    assert.equal(afterUpdate.meta.title, 'T2');
    assert.equal(afterUpdate.meta.ownerOrg, 'acme');
    assert.deepEqual((await listArtifacts(deps, 'alex')).map((m) => m.ownerOrg), ['acme']);

    // A publisher with no organisation stores none.
    const lone = createArtifactTools(deps, { auth: withOrg(undefined) });
    const loneId = body(await lone.call('artifact_publish', { title: 'Solo', html: PAGE })).id as string;
    assert.equal('ownerOrg' in ((await store.get(loneId as never)) ?? {}), false);
  });

  test(`[${name}] ownerOrg is dropped, not refused, when the store does not keep it`, async () => {
    const { deps, store } = await make(false);
    assert.equal('keepsOwnerOrg' in store.capabilities, false);
    const tools = createArtifactTools(deps, { auth: withOrg('acme') });
    const result = await tools.call('artifact_publish', { title: 'T', html: PAGE });
    assert.equal(result.isError, undefined);
    const id = body(result).id as string;
    assert.equal('ownerOrg' in ((await store.get(id as never)) ?? {}), false);
    assert.equal((await getArtifact(deps, id)).meta.ownerOrg, undefined);
  });
}

test('publishArtifact takes ownerOrg only for a store that keeps it, and an upload ticket carries it to the publish', async () => {
  const adapter = createMemoryAdapter({ keepsOwnerOrg: true });
  const deps: Deps = {
    store: adapter.store, bodies: adapter.bodies, comments: adapter.comments,
    caps: { tickets: adapter.tickets },
    runtime: runtime(),
  };
  const direct = await publishArtifact(deps, { title: 'D', html: PAGE, owner: 'alex', ownerOrg: 'acme' });
  assert.equal(direct.meta.ownerOrg, 'acme');
  assert.equal('ownerOrg' in (await publishArtifact(deps, { title: 'E', html: PAGE, owner: 'alex', ownerOrg: '' })).meta, false);

  const tools = createArtifactTools(deps, { auth: withOrg('acme'), baseUrl: BASE });
  const minted = body(await tools.call('artifact_upload_url', { operation: 'publish', title: 'Via ticket' }));
  const ticket = (minted.url as string).split('/').pop() as string;
  const redeemed = await redeemUpload(deps, { ticket, scope: 'new', read: async () => PAGE });
  assert.equal(redeemed.meta.ownerOrg, 'acme');

  const noKeep = createMemoryAdapter();
  const dropped = await publishArtifact(
    { store: noKeep.store, bodies: noKeep.bodies, comments: noKeep.comments, runtime: runtime() },
    { title: 'N', html: PAGE, owner: 'alex', ownerOrg: 'acme' },
  );
  assert.equal('ownerOrg' in dropped.meta, false);
});

test('a default store’s capabilities are exactly what they were', () => {
  assert.deepEqual(createMemoryAdapter().store.capabilities, {
    atomicConditionalWrite: true, consistentListings: true, transactionalBodies: false, keepsRuntimeDeclaration: true,
  });
  assert.deepEqual(createMemoryAdapter({ keepsOwnerOrg: true }).store.capabilities, {
    atomicConditionalWrite: true, consistentListings: true, transactionalBodies: false, keepsRuntimeDeclaration: true, keepsOwnerOrg: true,
  });
});

test('scenarioDeps is deterministic, so the baseline stays comparable', async () => {
  const a = await runScenario();
  const b = await runScenario();
  assert.deepEqual(a, b);
  assert.ok(scenarioDeps());
});

test('responses.success receives the page-policy notes of a publish, and an empty list elsewhere', async () => {
  const got: Record<string, number> = {};
  const { tools } = await mount({
    responses: { success: ({ tool, notes, payload }) => { got[tool] = notes.length; return payload; } },
  });
  const fragment = '<title>F</title><h1>Hi</h1>';
  const published = body(await tools.call('artifact_publish', { title: 'F', html: fragment, normalize: true }));
  assert.equal(published.notes?.[0]?.code, 'wrapped_fragment');
  await tools.call('artifact_list', {});
  assert.deepEqual(got, { artifact_publish: 1, artifact_list: 0 });
});
