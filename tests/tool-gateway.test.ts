/**
 * The `ToolGateway` port against the streamable-HTTP adapter and a fake MCP server, plus the domain
 * rules for the manifest. Credentials are the host's: the token must reach the server and nothing else.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHttpToolGateway } from '../src/adapters/mcp/http-gateway.ts';
import { validateCapabilities } from '../src/domain/capability/registry.ts';
import { McpFailure, allowedTool, payloadOf, stableStringify, validateMcpConfig } from '../src/domain/tools/tools.ts';
import type { ToolGateway } from '../src/ports/index.ts';
import { fakeMcp, textResult, type FakeMcp, type FakeTool } from './fake-mcp.ts';

const TOKEN = 'tok-HOST-SECRET-9f2';
const TOOLS: FakeTool[] = [
  { name: 'list_events', description: 'Lists events', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { day: { type: 'string' } } }, run: (a) => ({ content: [{ type: 'text', text: JSON.stringify({ day: a.day ?? null, events: [1, 2] }) }], structuredContent: { events: [1, 2] } }) },
  { name: 'create_event', description: 'Creates one', annotations: { readOnlyHint: false }, run: (a) => textResult(`made ${String(a.title)}`) },
  { name: 'echo', description: 'Echo', run: (a) => textResult(JSON.stringify(a)) },
  { name: 'fail_tool', description: 'Reports failure', run: () => ({ content: [{ type: 'text', text: 'calendar is read-only today' }], isError: true }) },
  { name: 'explode', description: 'JSON-RPC error', run: () => { throw new Error('internal oops'); } },
];

interface Make { readonly name: string; make(fake: FakeMcp, extra?: { timeoutMs?: number }): ToolGateway }
const GATEWAYS: Make[] = [
  { name: 'http', make: (fake, extra) => createHttpToolGateway({ fetch: fake.fetch, servers: { Calendar: { url: 'https://mcp.example.test/mcp', headers: () => ({ authorization: `Bearer ${TOKEN}` }), ...(extra?.timeoutMs ? { timeoutMs: extra.timeoutMs } : {}) } } }) },
];

const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a failure'); }, (e: McpFailure) => e);

for (const { name, make } of GATEWAYS) {
  describe(`ToolGateway conformance: ${name}`, () => {
    it('lists the host-registered servers and their tools, following pagination, with annotations passed through', async () => {
      const fake = fakeMcp(TOOLS, { token: TOKEN });
      fake.mode.pageSize = 2;
      const gw = make(fake);
      assert.deepEqual(gw.servers(), ['Calendar']);
      const tools = await gw.listTools('Calendar');
      assert.deepEqual(tools.map((t) => t.name), TOOLS.map((t) => t.name));
      assert.deepEqual(tools[0]?.annotations, { readOnlyHint: true });
      assert.equal(tools[2]?.annotations, undefined, 'a hint is present only when the server declared it');
      assert.equal(fake.log.filter((l) => l.method === 'tools/list').length, 3);
    });

    it('does the handshake once and carries the session; the host credentials go to the server on every request', async () => {
      const fake = fakeMcp(TOOLS, { token: TOKEN });
      const gw = make(fake);
      await gw.callTool('Calendar', 'echo', { a: 1 });
      await gw.callTool('Calendar', 'echo', { a: 2 });
      assert.deepEqual(fake.log.map((l) => l.method), ['initialize', 'notifications/initialized', 'tools/call', 'tools/call']);
      assert.equal(fake.sessions, 1);
      assert.ok(fake.log.slice(1).every((l) => l.session === 'sess-1'));
      assert.ok(fake.log.every((l) => l.headers.authorization === `Bearer ${TOKEN}`));
    });

    it('a call returns content, structured content and the isError flag; a tool that reports failure is a result, not a throw', async () => {
      const gw = make(fakeMcp(TOOLS));
      const ok = await gw.callTool('Calendar', 'list_events', { day: 'mon' });
      assert.equal(ok.isError, false);
      assert.deepEqual(ok.structuredContent, { events: [1, 2] });
      const bad = await gw.callTool('Calendar', 'fail_tool', {});
      assert.equal(bad.isError, true);
    });

    it('reads a reply delivered as an SSE stream, ignoring notifications that precede it', async () => {
      const fake = fakeMcp(TOOLS);
      fake.mode.sse = true;
      const r = await make(fake).callTool('Calendar', 'echo', { x: 1 });
      assert.deepEqual(payloadOf(r), { x: 1 });
    });

    it('failures keep the contract vocabulary and the retry hints, and never carry the credential', async () => {
      const bad = fakeMcp(TOOLS, { token: 'a-different-token' });
      const f1 = await failure(make(bad).callTool('Calendar', 'echo', {}));
      assert.deepEqual([f1.code, f1.retryable], ['needs_reauth', false]);

      const down = fakeMcp(TOOLS);
      down.mode.status = 503;
      const f2 = await failure(make(down).listTools('Calendar'));
      assert.deepEqual([f2.code, f2.retryable], ['server_unavailable', true]);

      const throttled = fakeMcp(TOOLS);
      throttled.mode.status = 429;
      throttled.mode.retryAfter = 7;
      const f3 = await failure(make(throttled).callTool('Calendar', 'echo', {}));
      assert.deepEqual([f3.code, f3.retryable, f3.retryAfterMs], ['server_unavailable', true, 7000]);

      const offline = fakeMcp(TOOLS);
      offline.mode.network = true;
      assert.equal((await failure(make(offline).callTool('Calendar', 'echo', {}))).code, 'server_unavailable');

      const f4 = await failure(make(fakeMcp(TOOLS)).callTool('Calendar', 'no_such_tool', {}));
      assert.equal(f4.code, 'bad_request');

      const f5 = await failure(make(fakeMcp(TOOLS)).callTool('Calendar', 'explode', {}));
      assert.equal(f5.code, 'upstream_error');

      const f6 = await failure(make(fakeMcp(TOOLS)).listTools('Nope'));
      assert.deepEqual([f6.code, f6.server], ['server_not_connected', 'Nope']);

      for (const f of [f1, f2, f3, f4, f5, f6]) assert.ok(!f.message.includes(TOKEN), 'no error message carries a token');
    });

    it('a session the server forgot is re-established once, transparently', async () => {
      const fake = fakeMcp(TOOLS);
      const gw = make(fake);
      await gw.callTool('Calendar', 'echo', { n: 1 });
      fake.mode.dropSessionOnce = true;
      const r = await gw.callTool('Calendar', 'echo', { n: 2 });
      assert.deepEqual(payloadOf(r), { n: 2 });
      assert.equal(fake.sessions, 2);
    });

    it('an aborted call is cancelled, and a call past its deadline is server_unavailable', async () => {
      const slow = fakeMcp(TOOLS);
      const gw = make(slow);
      await gw.listTools('Calendar');
      slow.mode.hang = true;
      const ctl = new AbortController();
      const p = failure(gw.callTool('Calendar', 'echo', {}, { signal: ctl.signal }));
      setTimeout(() => ctl.abort(), 20);
      assert.equal((await p).code, 'cancelled');
      assert.equal((await failure(make(slow, { timeoutMs: 40 }).callTool('Calendar', 'echo', {}))).code, 'server_unavailable');
    });
  });
}

describe('mcp domain rules', () => {
  it('the manifest is servers with named tools; unknown fields, host: servers, empty lists and level view are refused', () => {
    const ok = validateMcpConfig({ servers: [{ server: 'Calendar', tools: ['list_events', 'list_events', 'get-doc'] }, { server: 'Docs', tools: ['read'], level: 'interact' }] });
    assert.deepEqual(ok, { servers: [{ server: 'Calendar', tools: ['list_events', 'get-doc'], level: 'admin' }, { server: 'Docs', tools: ['read'], level: 'interact' }] });
    for (const [bad, why] of [
      [{}, /non-empty list/], [{ servers: [] }, /non-empty list/], [{ servers: [{ server: 'host:files', tools: ['x'] }] }, /host bridge/],
      [{ servers: [{ server: 'A', tools: [] }] }, /non-empty list of tool names/], [{ servers: [{ server: 'A', tools: ['x'], level: 'view' }] }, /never spends/],
      [{ servers: [{ server: 'A', tools: ['x'] }, { server: 'A', tools: ['y'] }] }, /twice/], [{ servers: [{ server: 'A', tools: ['then'] }] }, /usable tool name/],
      [{ servers: [{ server: 'A', tools: ['toString'] }] }, /usable tool name/], [{ servers: [{ server: 'A', tools: ['x'], token: 't' }] }, /unknown field/],
      [{ servers: [{ server: 'bad/name', tools: ['x'] }] }, /1-64/], [{ servers: [{ tools: ['x'] }] }, /server's name/], [{ servers: 'A' }, /non-empty list/], [{ extra: 1, servers: [] }, /unknown option/],
    ] as const) assert.throws(() => validateMcpConfig(bad), why, JSON.stringify(bad));
    assert.deepEqual(validateCapabilities({ mcp: ok }).mcp, ok);
  });

  it('the allowlist matches exactly: server and tool, nothing by prefix or case', () => {
    const cfg = validateMcpConfig({ servers: [{ server: 'Calendar', tools: ['list_events'] }] });
    assert.ok(allowedTool(cfg, 'Calendar', 'list_events'));
    for (const [s, t] of [['calendar', 'list_events'], ['Calendar', 'list_event'], ['Calendar', 'create_event'], ['Other', 'list_events'], ['Calendar', 'constructor']] as const) assert.equal(allowedTool(cfg, s, t), null);
    assert.equal(allowedTool(undefined, 'Calendar', 'list_events'), null);
  });

  it('a call has an order-insensitive identity, and payload is structured content, else parsed text, else text', () => {
    assert.equal(stableStringify({ a: 1, b: { d: 2, c: [3, { y: 1, x: 2 }] } }), stableStringify({ b: { c: [3, { x: 2, y: 1 }], d: 2 }, a: 1 }));
    assert.notEqual(stableStringify({ a: 1 }), stableStringify({ a: 2 }));
    assert.equal(stableStringify(undefined), stableStringify(null), 'no input and null input are the same call');
    assert.deepEqual(payloadOf({ content: [{ type: 'text', text: '{"a":1}' }], structuredContent: { s: 1 } }), { s: 1 });
    assert.deepEqual(payloadOf({ content: [{ type: 'text', text: '{"a":1}' }] }), { a: 1 });
    assert.equal(payloadOf({ content: [{ type: 'text', text: 'plain words' }] }), 'plain words');
    assert.equal(payloadOf({ content: [{ type: 'image' }] }), undefined);
  });

  it('retryable is stamped for server_unavailable and rate_limited only, unless the producer says otherwise', () => {
    assert.equal(new McpFailure('server_unavailable', 'x').retryable, true);
    assert.equal(new McpFailure('needs_reauth', 'x').retryable, false);
    assert.equal(new McpFailure('upstream_error', 'x', { retryable: true }).retryable, true);
  });
});
