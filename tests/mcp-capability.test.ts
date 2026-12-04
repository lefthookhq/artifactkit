/**
 * `mcp` end to end: a page, the real bridge, host, chrome provider (cache, watches, consent), API
 * handler and server module, the real streamable-HTTP gateway, and a fake MCP server at the far end.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHttpToolGateway } from '../src/adapters/mcp/http-gateway.ts';
import { publishArtifact, shareArtifact, updateArtifact } from '../src/application/artifacts.ts';
import { createMcpProvider } from '../src/browser/providers/index.ts';
import { openAs, PAGE_HTML } from './runtime-harness.ts';
import { fakeMcp, textResult, type FakeMcp, type FakeTool } from './fake-mcp.ts';
import { makeArtifact, openPage, until } from './tier3-harness.ts';

const TOKEN = 'tok-HOST-SECRET-9f2';
const ALL = ['list_events', 'create_event', 'echo', 'fail_tool', 'explode', 'get-doc', 'untagged'];

function tools(counter: { n: Record<string, number> }): FakeTool[] {
  const seen = (name: string) => (counter.n[name] = (counter.n[name] ?? 0) + 1);
  return [
    { name: 'list_events', description: 'Lists events', annotations: { readOnlyHint: true }, run: (a) => { seen('list_events'); return { content: [{ type: 'text', text: JSON.stringify({ day: a.day ?? null, n: counter.n.list_events }) }] }; } },
    { name: 'create_event', description: 'Creates one', annotations: { readOnlyHint: false }, run: (a) => { seen('create_event'); return textResult(`made ${String(a.title)}`); } },
    { name: 'untagged', description: 'No annotations', run: () => { seen('untagged'); return { content: [{ type: 'text', text: JSON.stringify({ n: counter.n.untagged }) }] }; } },
    { name: 'echo', description: 'Echo', run: (a) => textResult(JSON.stringify(a)) },
    { name: 'get-doc', description: 'Hyphenated', run: () => ({ content: [{ type: 'text', text: '{"doc":"d1"}' }], structuredContent: { doc: 'd1' } }) },
    { name: 'fail_tool', description: 'Reports failure', run: () => ({ content: [{ type: 'text', text: 'calendar is read-only today' }], isError: true }) },
    { name: 'explode', description: 'JSON-RPC error', run: () => { throw new Error('internal oops'); } },
    { name: 'secret_tool', description: 'On the server but not in the manifest', run: () => textResult('classified') },
  ];
}

async function setup(manifest: Record<string, unknown> = { servers: [{ server: 'Calendar', tools: ALL }] }, providerOptions: Parameters<typeof createMcpProvider>[1] = {}) {
  const counter = { n: {} as Record<string, number> };
  const fake: FakeMcp = fakeMcp(tools(counter), { token: TOKEN });
  const gateway = createHttpToolGateway({ fetch: fake.fetch, servers: { Calendar: { url: 'https://mcp.example.test/mcp', headers: () => ({ authorization: `Bearer ${TOKEN}` }) } } });
  const { env, id } = await makeArtifact({ tools: gateway }, { mcp: manifest });
  const wrap = { mcp: (inner: Parameters<typeof createMcpProvider>[0]) => createMcpProvider(inner, { minRefetchMs: 25, ...providerOptions }) };
  const open = (token = 'tok_admin') => openPage(env, id, token, wrap);
  return { env, id, fake, counter, open, wrap };
}

const fails = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a failure'); }, (e: { code: string; server?: string; message: string; retryable?: boolean; retryAfterMs?: number; result?: { isError: boolean; content: { text: string }[] } }) => e);
const json = (value: unknown) => JSON.stringify(value);

describe('mcp: the manifest is an allowlist, enforced on every call', () => {
  it('a tool outside the manifest is not_in_manifest even though the server has it; list and describe show only what is allowed', async () => {
    const { open, counter } = await setup({ servers: [{ server: 'Calendar', tools: ['list_events', 'echo'] }] });
    const page = await open();
    const mcp = await page.claude.use('mcp');
    const e = await fails(mcp.callTool('Calendar', 'secret_tool', {}));
    assert.deepEqual([e.code, e.server], ['not_in_manifest', 'Calendar']);
    assert.equal((await fails(mcp.callTool('Elsewhere', 'echo', {}))).code, 'not_in_manifest');
    assert.equal((await fails(mcp.describeTool('Calendar', 'secret_tool'))).code, 'not_in_manifest');
    assert.equal((await fails(mcp.describeTool('Calendar', 'create_event'))).code, 'not_in_manifest', 'declared on the server, not in the manifest');
    const { servers } = await mcp.listTools();
    assert.deepEqual(servers.map((s: { server: string }) => s.server), ['Calendar']);
    assert.deepEqual(servers[0].tools.map((t: { name: string }) => t.name).sort(), ['echo', 'list_events']);
    assert.equal(servers[0].authStatus, 'connected');
    assert.equal(counter.n.secret_tool, undefined, 'it never reached the server');
    const d = await mcp.describeTool('Calendar', 'list_events');
    assert.deepEqual([d.name, d.annotations, typeof d.inputSchema], ['list_events', { readOnlyHint: true }, 'object']);
    page.close();
  });

  it('the page cannot widen the manifest by sending one: the server reads the stored declaration', async () => {
    const { env, id } = await setup({ servers: [{ server: 'Calendar', tools: ['echo'] }] });
    const r = await env.api(new Request(`https://kit.test/api/artifacts/${id}/cap/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok_admin', 'content-type': 'application/json' },
      body: json({ op: 'callTool', args: { server: 'Calendar', tool: 'secret_tool', input: {}, manifest: { servers: [{ server: 'Calendar', tools: ['secret_tool'] }] }, config: { servers: [{ server: 'Calendar', tools: ['secret_tool'] }] } } }),
    }));
    assert.equal(r.status, 403);
    assert.equal(((await r.json()) as { cap: { code: string } }).cap.code, 'not_in_manifest');
  });

  it('servers default to admin: an editor calls, a contributor is blocked_by_policy, a viewer never gets the capability; level interact opens it', async () => {
    const { open } = await setup();
    const ada = await open('tok_admin');
    assert.deepEqual((await (await ada.claude.use('mcp')).callTool('Calendar', 'echo', { a: 1 })).payload, { a: 1 });
    const casey = await open('tok_contrib');
    const mcpC = await casey.claude.use('mcp');
    assert.ok(mcpC, 'resolves for a contributor');
    assert.equal((await fails(mcpC.callTool('Calendar', 'echo', {}))).code, 'blocked_by_policy');
    assert.deepEqual((await mcpC.listTools()).servers, [], 'a server the viewer may not use is not listed');
    const vic = await open('tok_view');
    assert.equal(await vic.claude.use('mcp'), null, 'a viewer cannot reach the owner\'s credentials');
    for (const p of [ada, casey, vic]) p.close();

    const open2 = await setup({ servers: [{ server: 'Calendar', tools: ALL, level: 'interact' }] });
    const c2 = await open2.open('tok_contrib');
    assert.deepEqual((await (await c2.claude.use('mcp')).callTool('Calendar', 'echo', { b: 2 })).payload, { b: 2 });
    c2.close();
  });

  it('a server the host did not register is not listed and a call says server_not_connected', async () => {
    const { open } = await setup({ servers: [{ server: 'Calendar', tools: ['echo'] }, { server: 'Unregistered', tools: ['x'] }] });
    const page = await open();
    const mcp = await page.claude.use('mcp');
    assert.deepEqual((await mcp.listTools()).servers.map((s: { server: string }) => s.server), ['Calendar']);
    assert.equal((await fails(mcp.callTool('Unregistered', 'x', {}))).code, 'server_not_connected');
    assert.equal((await fails(mcp.server('Unregistered'))).code, 'server_not_connected');
    page.close();
  });

  it('resolves null with no gateway wired and when the page did not declare it', async () => {
    const none = await makeArtifact({}, { mcp: { servers: [{ server: 'Calendar', tools: ['echo'] }] } });
    const a = await openPage(none.env, none.id, 'tok_admin');
    assert.equal(await a.claude.use('mcp'), null);
    a.close();
  });
});

describe('mcp: calls and their failures', () => {
  it('callTool resolves content, structured content and a payload; the server handle returns payloads; hyphenated tools are reachable', async () => {
    const { open } = await setup();
    const page = await open();
    const mcp = await page.claude.use('mcp');
    const r = await mcp.callTool('Calendar', 'list_events', { day: 'mon' });
    assert.deepEqual(r.payload, { day: 'mon', n: 1 });
    assert.equal(r.content[0].type, 'text');
    assert.equal(r.cache, undefined, 'a fresh result carries no cache marker');
    assert.deepEqual((await mcp.callTool('Calendar', 'get-doc')).structuredContent, { doc: 'd1' });
    const handle = await mcp.server('Calendar');
    assert.ok(Object.isFrozen(handle));
    assert.deepEqual(await handle.echo({ z: 1 }), { z: 1 });
    assert.deepEqual(await handle['get-doc'](), { doc: 'd1' });
    assert.equal(Object.hasOwn(handle, 'then'), false);
    page.close();
  });

  it('a tool that reports failure REJECTS tool_error carrying the whole envelope; the other codes keep their meaning and hints', async () => {
    const { open, fake } = await setup();
    const page = await open();
    const mcp = await page.claude.use('mcp');
    const te = await fails(mcp.callTool('Calendar', 'fail_tool', {}));
    assert.deepEqual([te.code, te.message, te.result?.isError], ['tool_error', 'calendar is read-only today', true]);
    assert.equal(te.retryable, undefined);
    assert.equal((await fails(mcp.callTool('Calendar', 'explode', {}))).code, 'upstream_error');

    fake.mode.status = 503;
    const down = await fails(mcp.callTool('Calendar', 'echo', { x: 1 }));
    assert.deepEqual([down.code, down.retryable], ['server_unavailable', true]);
    fake.mode.status = 429;
    fake.mode.retryAfter = 9;
    const slow = await fails(mcp.callTool('Calendar', 'echo', { x: 2 }));
    assert.deepEqual([slow.code, slow.retryable, slow.retryAfterMs], ['server_unavailable', true, 9000]);
    fake.mode.status = 401;
    const auth = await fails(mcp.callTool('Calendar', 'echo', { x: 3 }));
    assert.deepEqual([auth.code, auth.retryable], ['needs_reauth', undefined], 'never retry needs_reauth');
    assert.equal((await mcp.listTools()).servers[0].authStatus, 'needs_reauth');
    assert.equal((await fails(mcp.server('Calendar'))).code, 'needs_reauth');
    delete fake.mode.status;
    page.close();
  });

  it('malformed calls are bad_request: non-strings, non-JSON input (Map, Date, BigInt), input over 1 MiB', async () => {
    const { open } = await setup();
    const page = await open();
    const mcp = await page.claude.use('mcp');
    assert.equal((await fails(mcp.callTool(7, 'echo'))).code, 'bad_request');
    assert.equal((await fails(mcp.callTool('Calendar', 'echo', new Map()))).code, 'bad_request');
    assert.equal((await fails(mcp.callTool('Calendar', 'echo', { d: new Date() }))).code, 'bad_request');
    assert.equal((await fails(mcp.callTool('Calendar', 'echo', { big: 1n }))).code, 'bad_request');
    assert.equal((await fails(mcp.callTool('Calendar', 'echo', { s: 'x'.repeat(1024 * 1024 + 1) }))).code, 'bad_request');
    assert.equal((await fails(mcp.callTool('Calendar', 'echo', {}, { signal: {} }))).code, 'bad_request');
    assert.equal((await fails(mcp.invalidate(undefined, undefined, {}))).code, 'bad_request', 'input requires server and tool');
    page.close();
  });

  it('abort rejects cancelled promptly, before or during the call', async () => {
    const { open, fake } = await setup();
    const page = await open();
    const mcp = await page.claude.use('mcp');
    const pre = new AbortController();
    pre.abort();
    assert.equal((await fails(mcp.callTool('Calendar', 'echo', {}, { signal: pre.signal }))).code, 'cancelled');
    await mcp.callTool('Calendar', 'echo', { warm: 1 });
    fake.mode.hang = true;
    const ctl = new AbortController();
    const p = fails(mcp.callTool('Calendar', 'echo', { slow: 1 }, { signal: ctl.signal }));
    setTimeout(() => ctl.abort(), 30);
    assert.equal((await p).code, 'cancelled');
    fake.mode.hang = false;
    page.close();
  });

  it('nothing a page can see carries the host credential', async () => {
    const { open, fake } = await setup();
    const page = await open();
    const mcp = await page.claude.use('mcp');
    const seen: unknown[] = [];
    seen.push(await mcp.listTools(), await mcp.describeTool('Calendar', 'echo'), await mcp.callTool('Calendar', 'echo', { a: 1 }));
    fake.mode.status = 401;
    seen.push(await fails(mcp.callTool('Calendar', 'echo', { a: 2 })));
    fake.mode.status = 500;
    seen.push(await fails(mcp.callTool('Calendar', 'echo', { a: 3 })));
    assert.ok(!json(seen).includes(TOKEN));
    assert.ok(fake.log.some((l) => l.headers.authorization === `Bearer ${TOKEN}`), 'but it did reach the server');
    page.close();
  });
});

describe('mcp: caching', () => {
  it('a read-only tool is stored by default but served only within staleTime, which defaults to 0; an explicit staleTime serves with a cache marker', async () => {
    const { open, counter } = await setup();
    const page = await open();
    const mcp = await page.claude.use('mcp');
    await mcp.callTool('Calendar', 'list_events', { d: 1 });
    await mcp.callTool('Calendar', 'list_events', { d: 1 });
    assert.equal(counter.n.list_events, 2, 'staleTime 0: a repeat executes');
    const a = await mcp.callTool('Calendar', 'list_events', { d: 1 }, { cache: { staleTime: 60_000 } });
    assert.equal(counter.n.list_events, 2, 'served from the entry the last call stored');
    assert.equal(typeof a.cache.storedAt, 'number');
    assert.equal(a.cache.revalidating, false);
    const reordered = await mcp.callTool('Calendar', 'list_events', JSON.parse('{"d":1}'), { cache: { staleTime: 60_000 } });
    assert.equal(reordered.cache !== undefined, true);
    await mcp.callTool('Calendar', 'list_events', { d: 1 }, { cache: { staleTime: 60_000, refresh: true } });
    assert.equal(counter.n.list_events, 3, 'refresh executes and overwrites');
    await mcp.callTool('Calendar', 'list_events', { d: 2 }, { cache: { staleTime: 60_000 } });
    assert.equal(counter.n.list_events, 4, 'a different input is a different call');
    await mcp.callTool('Calendar', 'list_events', { d: 1 }, { cache: false });
    assert.equal(counter.n.list_events, 5, 'false never caches');
    page.close();
  });

  it('input identity is order-insensitive', async () => {
    const { open, counter } = await setup();
    const page = await open();
    const mcp = await page.claude.use('mcp');
    await mcp.callTool('Calendar', 'list_events', { a: 1, b: { c: 2, d: 3 } }, { cache: { staleTime: 60_000 } });
    await mcp.callTool('Calendar', 'list_events', { b: { d: 3, c: 2 }, a: 1 }, { cache: { staleTime: 60_000 } });
    assert.equal(counter.n.list_events, 1);
    page.close();
  });

  it('a declared write is never cached, even on request; an unannotated tool is cached only on request', async () => {
    const { open, counter } = await setup();
    const page = await open();
    const mcp = await page.claude.use('mcp');
    await mcp.callTool('Calendar', 'create_event', { title: 'a' }, { cache: { staleTime: 60_000 } });
    await mcp.callTool('Calendar', 'create_event', { title: 'a' }, { cache: { staleTime: 60_000 } });
    assert.equal(counter.n.create_event, 2, 'the policy floor: a write is never served from a cache');
    await mcp.callTool('Calendar', 'untagged', {});
    await mcp.callTool('Calendar', 'untagged', {}, { cache: { staleTime: 60_000 } });
    assert.equal(counter.n.untagged, 2, 'unannotated and uncached by default, so the second executed (and stored)');
    await mcp.callTool('Calendar', 'untagged', {}, { cache: { staleTime: 60_000 } });
    assert.equal(counter.n.untagged, 2, 'opted in, so now served');
    page.close();
  });

  it('invalidate drops what matches: all, one server, one tool, one exact input', async () => {
    const { open, counter } = await setup();
    const page = await open();
    const mcp = await page.claude.use('mcp');
    const read = (d: number) => mcp.callTool('Calendar', 'list_events', { d }, { cache: { staleTime: 60_000 } });
    await read(1); await read(2);
    assert.equal(counter.n.list_events, 2);
    await mcp.invalidate('Calendar', 'list_events', { d: 1 });
    await read(1); await read(2);
    assert.equal(counter.n.list_events, 3, 'only the exact input re-executed');
    await mcp.invalidate('Calendar', 'list_events');
    await read(1); await read(2);
    assert.equal(counter.n.list_events, 5);
    await mcp.invalidate();
    await read(1);
    assert.equal(counter.n.list_events, 6);
    page.close();
  });

  it('two identical read calls in flight share one execution', async () => {
    const { open, counter } = await setup();
    const page = await open();
    const mcp = await page.claude.use('mcp');
    const [a, b] = await Promise.all([mcp.callTool('Calendar', 'list_events', { q: 1 }), mcp.callTool('Calendar', 'list_events', { q: 1 })]);
    assert.equal(counter.n.list_events, 1);
    assert.deepEqual(a.payload, b.payload);
    page.close();
  });
});

describe('mcp: watchTool', () => {
  it('delivers data, replays the cached entry marked, refetches on invalidate, and keeps last-good data on a transient failure', async () => {
    const { open, counter, fake } = await setup();
    const page = await open();
    const mcp = await page.claude.use('mcp');
    const events: { type: string; result?: { payload: { n: number }; cache?: { revalidating: boolean } }; error?: { code: string; retryable?: boolean } }[] = [];
    const stop = mcp.watchTool('Calendar', 'list_events', { day: 'x' }, (e: never) => events.push(e));
    assert.equal(events.length, 0, 'the first delivery is no earlier than a microtask');
    await until(() => events.find((e) => e.type === 'data'), 'the first data');
    assert.equal(events[0]?.result?.payload.n, 1);

    const second: typeof events = [];
    const stop2 = mcp.watchTool('Calendar', 'list_events', { day: 'x' }, (e: never) => second.push(e));
    await until(() => second.length > 0, 'a replay');
    assert.ok(second[0]?.result?.cache, 'a replay is marked');
    assert.equal(counter.n.list_events, 2, 'stale (staleTime 0) so the replay also refreshes');
    await until(() => events.filter((e) => e.type === 'data').length >= 2 && second.filter((e) => e.type === 'data').length >= 2, 'both watchers to hear the refresh');

    const before = counter.n.list_events;
    await mcp.invalidate('Calendar', 'list_events', { day: 'x' });
    await until(() => (counter.n.list_events ?? 0) > before, 'a refetch after invalidate');

    fake.mode.status = 503;
    await mcp.invalidate('Calendar', 'list_events', { day: 'x' });
    const err = await until(() => events.find((e) => e.type === 'error'), 'an error event');
    assert.deepEqual([err.error?.code, err.error?.retryable], ['server_unavailable', true]);
    delete fake.mode.status;
    stop(); stop2();
    stop(); // idempotent
    const count = events.length;
    await mcp.invalidate();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(events.length, count, 'after unsubscribe the handler never fires');
    page.close();
  });

  it('polls on refetchInterval (clamped to the floor) and pauses while the page is hidden, catching up on return', async () => {
    let hidden = false;
    const listeners = new Set<() => void>();
    const { open, counter } = await setup(undefined, { visibility: { hidden: () => hidden, onChange: (fn) => (listeners.add(fn), () => listeners.delete(fn)) } });
    const page = await open();
    const mcp = await page.claude.use('mcp');
    const got: unknown[] = [];
    const stop = mcp.watchTool('Calendar', 'list_events', null, (e: never) => got.push(e), { refetchInterval: 1 });
    await until(() => counter.n.list_events, 'the first fetch');
    await until(() => (counter.n.list_events ?? 0) >= 3, 'polling at the 25 ms floor the test lowered (1 ms asked)');
    hidden = true;
    await new Promise((r) => setTimeout(r, 60));
    const paused = counter.n.list_events ?? 0;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(counter.n.list_events, paused, 'no polling while hidden');
    hidden = false;
    for (const l of listeners) l();
    await until(() => (counter.n.list_events ?? 0) > paused, 'a catch-up refetch on return');
    stop();
    page.close();
  });

  it('watching a declared write is a bad_request error event; a malformed handler is a TypeError; the 65th watch is bad_request', async () => {
    const { open } = await setup();
    const page = await open();
    const mcp = await page.claude.use('mcp');
    const events: { error?: { code: string } }[] = [];
    mcp.watchTool('Calendar', 'create_event', { title: 'x' }, (e: never) => events.push(e));
    await until(() => events.length, 'the refusal');
    assert.equal(events[0]?.error?.code, 'bad_request');
    assert.throws(() => mcp.watchTool('Calendar', 'echo', null, 'nope'), TypeError);

    const stops: (() => void)[] = [];
    const errors: { error?: { code: string } }[] = [];
    for (let i = 0; i < 65; i++) stops.push(mcp.watchTool('Calendar', 'list_events', { i }, (e: never) => { if ((e as { type: string }).type === 'error') errors.push(e); }));
    await until(() => errors.find((e) => e.error?.code === 'bad_request'), 'the watch limit');
    stops.forEach((s) => s());
    page.close();
  });

  it('an authz denial arrives as an error event the page should treat as a retraction', async () => {
    const { open } = await setup({ servers: [{ server: 'Calendar', tools: ['list_events'], level: 'admin' }] });
    const casey = await open('tok_contrib');
    const mcp = await casey.claude.use('mcp');
    const events: { type: string; error?: { code: string } }[] = [];
    mcp.watchTool('Calendar', 'list_events', null, (e: never) => events.push(e));
    const e = await until(() => events.find((x) => x.type === 'error'), 'a denial');
    assert.equal(e.error?.code, 'blocked_by_policy');
    casey.close();
  });
});

describe('mcp: consent and sharing', () => {
  it('a viewer who declines a server gets not_in_manifest for it, asked once', async () => {
    const asked: string[] = [];
    const { open, counter } = await setup(undefined, { consent: async (server) => (asked.push(server), false) });
    const page = await open();
    const mcp = await page.claude.use('mcp');
    assert.equal((await fails(mcp.callTool('Calendar', 'echo', {}))).code, 'not_in_manifest');
    assert.equal((await fails(mcp.callTool('Calendar', 'list_events', {}))).code, 'not_in_manifest');
    assert.deepEqual(asked, ['Calendar']);
    assert.equal(counter.n.list_events, undefined);
    page.close();
  });

  it('a page that declares mcp can never be public, in either order', async () => {
    const { env, id } = await setup();
    await assert.rejects(shareArtifact(env.deps, { id, by: 'u_sean' }), /never be shared by public link/);

    const plain = await publishArtifact(env.deps, { title: 'P', html: PAGE_HTML, owner: 'u_sean' });
    await shareArtifact(env.deps, { id: plain.meta.id, by: 'u_sean' });
    await assert.rejects(
      updateArtifact(env.deps, { id: plain.meta.id, by: 'u_sean', expectedVersion: 1, html: PAGE_HTML, capabilities: { mcp: { servers: [{ server: 'Calendar', tools: ['echo'] }] } } }),
      /public link/,
    );
    const stillShared = (await import('../src/application/artifacts.ts')).getArtifact;
    assert.equal((await stillShared(env.deps, plain.meta.id)).meta.version, 1, 'the refused update changed nothing');
  });

  it('even a link visitor who somehow holds a session cannot reach it: it is not in their manifest', async () => {
    const { env, id } = await setup();
    const visitor = await openAs(env, id, { shareToken: 'whatever' });
    assert.equal(await visitor.claude.use('mcp'), null);
    visitor.close();
  });

  it('declaring it wrongly is refused at publish in words an author can act on', async () => {
    const { env } = await makeArtifact({}, {});
    const publish = (mcp: unknown) => publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { mcp } });
    await assert.rejects(publish({}), /non-empty list/);
    await assert.rejects(publish({ servers: [{ server: 'host:files', tools: ['read'] }] }), /host bridge/);
    await assert.rejects(publish({ servers: [{ server: 'A', tools: ['x'], level: 'view' }] }), /never spends/);
  });
});
