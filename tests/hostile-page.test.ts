/**
 * A hostile page, round 3. The artifact is untrusted: it can post ANY `artifactkit.cap` message to the
 * chrome, not just the ones its own namespaces send. Every test here sends RAW messages (no namespace,
 * no bridge) to a REAL `mountCapabilities` host and asserts two things: the page is refused with a typed
 * error, and nothing it should not reach was called (the server stub records every request it gets, and
 * chrome-supplied providers are spies).
 *
 * The server stub stands in for the API on purpose: the rule under test is "the chrome never forwards what
 * the page's own namespace does not expose", which holds whatever the server would have answered.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCapabilityHost, type CapabilityProvider } from '../src/browser/host.ts';
import { mountCapabilities, type MountedCapabilities } from '../src/browser/mount.ts';
import { CAP_CHANNEL, STORAGE_CHANNEL } from '../src/browser/protocol.ts';
import { createCommentsProvider } from '../src/browser/providers/comments.ts';
import { createDictationProvider, type RecognizerHandlers } from '../src/browser/providers/dictation.ts';
import { createDownloadsProvider } from '../src/browser/providers/downloads.ts';
import { createHttpProvider } from '../src/browser/providers/http.ts';
import { createMcpProvider } from '../src/browser/providers/mcp.ts';
import { createPermissionsProvider } from '../src/browser/providers/permissions.ts';
import { flush } from './runtime-harness.ts';

interface ServerCall { readonly cap: string; readonly op: string; readonly args: Record<string, unknown> }
type Reply = { channel: string; token: string; id: string; ok?: boolean; result?: unknown; error?: { code: string; message: string }; sub?: string; kind?: string };

const CHROME_ONLY = new Set(['downloads', 'dictation']);
const mounted: MountedCapabilities[] = [];
after(() => mounted.forEach((m) => m.dispose()));

/** A real chrome over a recording server stub. `names` is the manifest the viewer's level gets from the server. */
async function chromeFor(names: readonly string[], extra: { providers?: Record<string, CapabilityProvider>; loadedVersion?: number | null; state?: Record<string, string> } = {}) {
  const calls: ServerCall[] = [];
  const state: Record<string, string> = { sample: 'prompt', ...(extra.state ?? {}) };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchStub = (async (url: string, init?: RequestInit) => {
    const path = new URL(url, 'https://kit.test').pathname;
    if (path.endsWith('/cap/events')) return json({ events: [], cursor: 0 });
    if (path.endsWith('/cap') && (init?.method ?? 'GET') === 'GET') return json({ manifest: names.map((name) => ({ name, chromeOnly: CHROME_ONLY.has(name), config: {} })) });
    const cap = decodeURIComponent(path.split('/cap/')[1] ?? '');
    const body = JSON.parse(String(init?.body ?? '{}')) as { op: string; args?: Record<string, unknown> };
    calls.push({ cap, op: body.op, args: body.args ?? {} });
    if (cap === 'permissions' && body.op === 'state') return json({ result: { ...state } });
    if (cap === 'permissions' && body.op === 'record') {
      for (const [k, v] of Object.entries((body.args?.decisions ?? {}) as Record<string, string>)) state[k] = v;
      return json({ result: { ...state } });
    }
    return json({ result: null });
  }) as unknown as typeof fetch;

  const replies: Reply[] = [];
  const frame = { postMessage: (message: unknown) => void replies.push(message as Reply) };
  const chrome: MountedCapabilities = await mountCapabilities({
    frame: { contentWindow: frame },
    artifactId: 'a1',
    baseUrl: 'https://kit.test',
    fetch: fetchStub,
    ...(extra.loadedVersion === null ? {} : { loadedVersion: extra.loadedVersion ?? 3 }),
    pollMs: 60_000,
    ...(extra.providers ? { providers: extra.providers } : {}),
    target: { addEventListener: () => {}, removeEventListener: () => {} },
  });

  mounted.push(chrome);
  let n = 0;
  /** One raw message from the page; resolves to the chrome's reply (or null when it said nothing). */
  const send = async (message: Record<string, unknown>): Promise<Reply | null> => {
    const id = typeof message.id === 'string' ? message.id : `r${++n}`;
    chrome.host.onMessage({ data: { channel: CAP_CHANNEL, token: 'tok', id, ...message }, source: frame } as unknown as MessageEvent);
    await flush(4);
    return [...replies].reverse().find((r) => r.id === id && r.channel === 'artifactkit.cap.reply') ?? null;
  };
  const refused = (r: Reply | null) => r?.ok === false;
  return { chrome, calls, replies, send, frame, state, refused, serverCalls: (cap: string) => calls.filter((c) => c.cap === cap) };
}

const spy = (impl: Partial<CapabilityProvider> = {}) => {
  const seen: { op: string; args: Record<string, unknown> }[] = [];
  const provider: CapabilityProvider = {
    call: async (op, args) => (seen.push({ op, args }), null),
    subscribe: (op, args) => (seen.push({ op: `subscribe:${op}`, args }), () => {}),
    ...impl,
  };
  return { provider, seen };
};

describe('hostile page: capabilities the server did not grant', () => {
  it('a chrome-supplied provider that is not in the server manifest is not registered, so a guest cannot start dictation', async () => {
    const dictation = spy();
    // The server withheld dictation (members only); the chrome supplies a provider for every viewer.
    const t = await chromeFor(['user', 'db'], { providers: { dictation: dictation.provider } });
    assert.deepEqual(t.chrome.manifest.map((m) => m.name), ['user', 'db']);
    const start = await t.send({ cap: 'dictation', op: 'start', args: {} });
    assert.equal(start?.ok, false);
    assert.equal(start?.error?.code, 'not_granted');
    const events = await t.send({ cap: 'dictation', op: 'events', args: {}, subscribe: true });
    assert.equal(events?.ok, false);
    assert.deepEqual(dictation.seen, [], 'the provider was never invoked');
  });

  it('the host itself refuses a capability outside the manifest it was given, with no provider call', async () => {
    const allowed = spy();
    const hidden = spy();
    const replies: Reply[] = [];
    const frame = { postMessage: (m: unknown) => void replies.push(m as Reply) };
    const host = createCapabilityHost({
      frame: () => frame,
      providers: { db: allowed.provider, dictation: hidden.provider },
      manifest: () => [{ name: 'db' }],
      ops: { dictation: { call: ['start'] } },
    });
    host.onMessage({ data: { channel: CAP_CHANNEL, token: 't', id: 'x1', cap: 'dictation', op: 'start' }, source: frame } as unknown as MessageEvent);
    host.onMessage({ data: { channel: CAP_CHANNEL, token: 't', id: 'x2', cap: 'dictation', op: 'events', subscribe: true }, source: frame } as unknown as MessageEvent);
    await flush(3);
    assert.deepEqual(replies.map((r) => [r.id, r.ok, r.error?.code]), [['x1', false, 'not_granted'], ['x2', false, 'not_granted']]);
    assert.deepEqual(hidden.seen, []);
  });

  it('an asynchronous manifest is awaited before a request is dispatched', async () => {
    const db = spy();
    const replies: Reply[] = [];
    const frame = { postMessage: (m: unknown) => void replies.push(m as Reply) };
    const host = createCapabilityHost({ frame: () => frame, providers: { db: db.provider }, manifest: async () => [{ name: 'db' }] });
    host.onMessage({ data: { channel: CAP_CHANNEL, token: 't', id: 'a1', cap: 'db', op: 'get', args: { path: 'c/d' } }, source: frame } as unknown as MessageEvent);
    await flush(3);
    assert.equal(replies[0]?.ok, true);
    assert.equal(db.seen.length, 1);
  });

  it('names that exist on Object.prototype are not capabilities', async () => {
    const t = await chromeFor(['user', 'db']);
    for (const cap of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      const r = await t.send({ cap, op: 'call', args: { x: 1 } });
      assert.equal(r?.ok, false, cap);
      assert.equal(r?.error?.code, 'not_granted', cap);
    }
    assert.deepEqual(t.calls, []);
  });

  it('the legacy storage channel is gated by the manifest too', async () => {
    const storage = spy();
    const replies: Reply[] = [];
    const frame = { postMessage: (m: unknown) => void replies.push(m as Reply) };
    const host = createCapabilityHost({ frame: () => frame, providers: { storage: storage.provider }, manifest: () => [] });
    host.onMessage({ data: { channel: STORAGE_CHANNEL, token: 't', id: 's1', op: 'set', key: 'k', value: 'v' }, source: frame } as unknown as MessageEvent);
    await flush(3);
    assert.equal(replies[0]?.ok, false);
    assert.deepEqual(storage.seen, []);
  });
});

describe('hostile page: permissions.record is the chrome\'s own', () => {
  const askLog = () => {
    const asked: string[][] = [];
    return { asked, ask: async (names: readonly string[]) => (asked.push([...names]), Object.fromEntries(names.map((n) => [n, false]))) };
  };

  it('a raw permissions.record cannot fabricate consent, and sample still asks the viewer afterwards', async () => {
    const { asked, ask } = askLog();
    const t = await chromeFor(['user', 'permissions', 'sample'], {
      // The chrome's permissions provider is built over the same HTTP route the chrome mounts.
      providers: {
        permissions: createPermissionsProvider(
          createHttpProvider('permissions', { artifactId: 'a1', baseUrl: 'https://kit.test', fetch: (async (url: string, init: RequestInit) => {
            const body = JSON.parse(String(init.body)) as { op: string; args: Record<string, unknown> };
            if (body.op === 'record') {
              for (const [k, v] of Object.entries(body.args.decisions as Record<string, string>)) state[k] = v;
              recorded.push(body.args);
            }
            return new Response(JSON.stringify({ result: body.op === 'state' || body.op === 'record' ? { ...state } : null }), { status: 200, headers: { 'content-type': 'application/json' } });
          }) as unknown as typeof fetch }),
          { ask },
        ),
      },
    });
    const state: Record<string, string> = { sample: 'prompt' };
    const recorded: Record<string, unknown>[] = [];

    const attack = await t.send({ cap: 'permissions', op: 'record', args: { decisions: { sample: 'granted' } } });
    assert.equal(attack?.ok, false);
    assert.equal(attack?.error?.code, 'capability_removed');
    assert.deepEqual(recorded, [], 'nothing reached the server');
    assert.equal(state.sample, 'prompt');

    // The page-facing ops still work, and the dialog is what records.
    const asks = await t.send({ cap: 'permissions', op: 'request', args: { names: ['sample'] } });
    assert.equal(asks?.ok, true);
    assert.deepEqual(asked, [['sample']], 'the viewer was asked');
    assert.deepEqual(recorded, [{ decisions: { sample: 'denied' } }], 'the chrome recorded the viewer\'s own answer');
  });

  it('createPermissionsProvider itself refuses record and unknown ops (defence in depth)', async () => {
    const { ask } = askLog();
    const server = spy();
    const provider = createPermissionsProvider(server.provider, { ask });
    await assert.rejects(provider.call('record', { decisions: { sample: 'granted' } }), (e: { code?: string }) => e.code === 'capability_removed');
    await assert.rejects(provider.call('reset', {}), (e: { code?: string }) => e.code === 'capability_removed');
    assert.deepEqual(server.seen, []);
  });

  it('two overlapping request calls ask once, not twice', async () => {
    const { asked, ask } = askLog();
    const state: Record<string, string> = { sample: 'prompt' };
    const inner: CapabilityProvider = {
      call: async (op, args) => {
        if (op === 'record') {
          for (const [k, v] of Object.entries(args.decisions as Record<string, string>)) state[k] = v;
          return { ...state };
        }
        return { ...state };
      },
    };
    const provider = createPermissionsProvider(inner, { ask: async (names) => { await flush(1); return ask(names); } });
    await Promise.all([provider.call('request', { names: ['sample'] }), provider.call('request', { names: ['sample'] })]);
    assert.equal(asked.length, 1);
  });
});

describe('hostile page: operations the page\'s own namespace does not expose', () => {
  /** capability -> raw ops its namespace never sends (the server module or a helper has them). */
  const ATTACKS: Record<string, readonly string[]> = {
    user: ['setProfile', 'grant', 'delete'],
    db: ['batch', 'strReplace', 'watchDoc', 'watchQuery', 'listCollections', 'deleteCollection'],
    artifact: ['edit', 'sync', 'delete', 'unpublish'],
    permissions: ['record', 'reset'],
    comments: ['list', 'delete', 'sendToClaude', 'canSendToClaude', 'purge'],
    assets: ['purge', 'presign', 'share'],
    files: ['write', 'delete', 'mkdir'],
    room: ['connect', 'poll', 'disconnect', 'kick'],
    sample: ['start', 'poll', 'cancel', 'run'],
    mcp: ['callTool', 'call', 'watch', 'grant'],
    storage: ['purge', 'rename'],
  };

  it('every such op is refused with a typed error and reaches neither a provider nor the server', async () => {
    const supplied = { downloads: spy(), dictation: spy() };
    const t = await chromeFor(
      ['user', 'db', 'artifact', 'permissions', 'comments', 'assets', 'files', 'room', 'sample', 'mcp', 'storage', 'downloads', 'dictation'],
      { providers: { downloads: supplied.downloads.provider, dictation: supplied.dictation.provider, permissions: createPermissionsProvider(spy().provider, { ask: async () => ({}) }) } },
    );
    const failures: string[] = [];
    for (const [cap, ops] of Object.entries(ATTACKS)) {
      for (const op of ops) {
        const r = await t.send({ cap, op, args: { path: 'c/d', decisions: { sample: 'granted' }, server: 's', tool: 't' } });
        if (!(r?.ok === false && typeof r.error?.code === 'string' && r.error.code !== 'error')) failures.push(`${cap}.${op} -> ${JSON.stringify(r)}`);
      }
    }
    for (const [cap, op] of [['downloads', 'record'], ['downloads', 'saveAll'], ['dictation', 'viewerStop'], ['dictation', 'events'], ['dictation', 'record']] as const) {
      const r = await t.send({ cap, op, args: {} });
      if (r?.ok !== false) failures.push(`${cap}.${op} -> ${JSON.stringify(r)}`);
    }
    assert.deepEqual(failures, []);
    assert.deepEqual(t.calls.filter((c) => c.cap !== 'permissions' || c.op !== 'state'), [], 'the server was never called for any of them');
    assert.deepEqual(supplied.downloads.seen, []);
    assert.deepEqual(supplied.dictation.seen, []);
  });

  it('a stream op sent as a plain call, and a plain op sent as a stream, are both refused', async () => {
    const t = await chromeFor(['user', 'db', 'room', 'sample', 'mcp']);
    for (const [cap, op] of [['db', 'watchDoc'], ['room', 'stream'], ['sample', 'run'], ['mcp', 'watch'], ['mcp', 'call']] as const) {
      assert.equal((await t.send({ cap, op, args: {} }))?.ok, false, `${cap}.${op} as a call`);
    }
    for (const [cap, op] of [['db', 'get'], ['db', 'set'], ['room', 'poll'], ['sample', 'start'], ['mcp', 'callTool'], ['user', 'me']] as const) {
      assert.equal((await t.send({ cap, op, args: {}, subscribe: true }))?.ok, false, `${cap}.${op} as a stream`);
    }
    assert.deepEqual(t.calls, []);
  });

  it('the page-facing ops still pass through', async () => {
    const t = await chromeFor(['user', 'db', 'storage', 'assets', 'files']);
    for (const [cap, op, args] of [['user', 'me', {}], ['db', 'get', { path: 'c/d' }], ['db', 'query', { path: 'c' }], ['storage', 'get', { key: 'k' }], ['assets', 'list', {}], ['files', 'list', {}]] as const) {
      assert.equal((await t.send({ cap, op, args }))?.ok, true, `${cap}.${op}`);
    }
  });

  it('artifact.publish carries the chrome\'s loadedVersion, never the page\'s; with none, the page\'s is dropped', async () => {
    const withVersion = await chromeFor(['user', 'artifact'], { loadedVersion: 3 });
    await withVersion.send({ cap: 'artifact', op: 'publish', args: { html: '<p>x</p>', loadedVersion: 999 } });
    assert.equal(withVersion.serverCalls('artifact')[0]?.args.loadedVersion, 3);

    const without = await chromeFor(['user', 'artifact'], { loadedVersion: null });
    await without.send({ cap: 'artifact', op: 'publish', args: { html: '<p>x</p>', loadedVersion: 999 } });
    assert.equal('loadedVersion' in (without.serverCalls('artifact')[0]?.args ?? {}), false, 'a page cannot pick its own compare-and-set version');
  });
});

describe('hostile page: subscriptions', () => {
  const rawHost = (providers: Record<string, CapabilityProvider>, extra: { maxSubscriptions?: number; ops?: Record<string, { call?: readonly string[]; subscribe?: readonly string[] }> } = {}) => {
    const replies: Reply[] = [];
    const frame = { postMessage: (m: unknown) => void replies.push(m as Reply) };
    const host = createCapabilityHost({
      frame: () => frame,
      providers,
      manifest: () => Object.keys(providers).map((name) => ({ name })),
      ops: { x: { call: ['go'], subscribe: ['feed'] }, y: { call: ['go'], subscribe: ['feed'] }, ...(extra.ops ?? {}) },
      ...(extra.maxSubscriptions === undefined ? {} : { maxSubscriptions: extra.maxSubscriptions }),
    });
    const post = (m: Record<string, unknown>) => host.onMessage({ data: { channel: CAP_CHANNEL, token: 't', ...m }, source: frame } as unknown as MessageEvent);
    return { host, replies, post };
  };

  it('a subscribe that throws synchronously is answered with the error and frees its slot', async () => {
    const throwing: CapabilityProvider = { call: async () => null, subscribe: () => { throw Object.assign(new Error('boom'), { code: 'capability_removed' }); } };
    const fine = spy();
    const { replies, post } = rawHost({ x: throwing, y: fine.provider }, { maxSubscriptions: 1 });
    for (let i = 0; i < 3; i++) post({ id: `bad${i}`, cap: 'x', op: 'feed', subscribe: true });
    await flush(3);
    assert.deepEqual(replies.filter((r) => r.id.startsWith('bad')).map((r) => [r.ok, r.error?.code]), [[false, 'capability_removed'], [false, 'capability_removed'], [false, 'capability_removed']]);
    post({ id: 'good', cap: 'y', op: 'feed', subscribe: true });
    await flush(3);
    assert.equal(replies.find((r) => r.id === 'good')?.ok, true, 'the single slot was not leaked by the failures');
  });

  it('reusing a live subscription id is refused instead of orphaning the first stream', async () => {
    let stops = 0;
    const live: CapabilityProvider = { call: async () => null, subscribe: () => () => void stops++ };
    const { replies, post } = rawHost({ x: live });
    post({ id: 's1', cap: 'x', op: 'feed', subscribe: true });
    post({ id: 's1', cap: 'x', op: 'feed', subscribe: true });
    await flush(3);
    const answers = replies.filter((r) => r.channel === 'artifactkit.cap.reply').map((r) => [r.ok, r.error?.code]);
    assert.deepEqual(answers.sort(), [[false, 'invalid'], [true, undefined]], 'one stream opened, the reuse was refused');
    post({ id: 'u1', cap: 'x', op: 'unsubscribe', args: { sub: 's1' } });
    await flush(3);
    assert.equal(stops, 1, 'the one real stream is still reachable and is stopped once');
  });

  it('unsubscribe is scoped to the capability: another capability\'s id cannot end this stream', async () => {
    let xStops = 0;
    const x: CapabilityProvider = { call: async () => null, subscribe: () => () => void xStops++ };
    const { post } = rawHost({ x, y: spy().provider });
    post({ id: 's1', cap: 'x', op: 'feed', subscribe: true });
    await flush(3);
    post({ id: 'u1', cap: 'y', op: 'unsubscribe', args: { sub: 's1' } });
    await flush(3);
    assert.equal(xStops, 0);
    post({ id: 'u2', cap: 'x', op: 'unsubscribe', args: { sub: 's1' } });
    await flush(3);
    assert.equal(xStops, 1);
  });

  it('unsubscribe without a string sub, and the same id on two capabilities, are handled', async () => {
    const { replies, post } = rawHost({ x: spy().provider, y: spy().provider });
    post({ id: 'u1', cap: 'x', op: 'unsubscribe', args: { sub: { evil: true } } });
    post({ id: 'same', cap: 'x', op: 'feed', subscribe: true });
    post({ id: 'same', cap: 'y', op: 'feed', subscribe: true });
    await flush(3);
    assert.equal(replies.find((r) => r.id === 'u1')?.ok, false);
    assert.deepEqual(replies.filter((r) => r.id === 'same').map((r) => r.ok), [true, true], 'ids are per capability');
  });
});

describe('hostile page: oversized and malformed arguments', () => {
  it('cyclic, over-deep, over-wide and over-large args get a typed refusal and no server call', async () => {
    const t = await chromeFor(['user', 'db', 'assets']);
    const cyclic: Record<string, unknown> = { path: 'c/d' };
    cyclic.self = cyclic;
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 200; i++) deep = (deep.next = {}) as Record<string, unknown>;
    const wide = Object.fromEntries(Array.from({ length: 300_000 }, (_, i) => [`k${i}`, i]));
    const big = new ArrayBuffer(70 * 1024 * 1024);

    const cases: [string, Record<string, unknown>, string][] = [
      ['cyclic', cyclic, 'invalid'],
      ['deep', root, 'invalid'],
      ['wide', wide, 'resource_exhausted'],
      ['big', { type: 'image/png', data: big }, 'resource_exhausted'],
      ['bigint', { n: 10n }, 'invalid'],
    ];
    for (const [name, args, code] of cases) {
      const r = await t.send({ cap: name === 'big' ? 'assets' : 'db', op: name === 'big' ? 'upload' : 'set', args });
      assert.equal(r?.ok, false, name);
      assert.equal(r?.error?.code, code, name);
    }
    assert.deepEqual(t.calls, []);
  });

  it('a normal-sized upload still passes the guard', async () => {
    const t = await chromeFor(['user', 'assets']);
    const r = await t.send({ cap: 'assets', op: 'upload', args: { type: 'image/png', data: new ArrayBuffer(2 * 1024 * 1024) } });
    assert.equal(r?.ok, true);
  });

  it('messages with an absurd token, id, cap or op, and non-object args, are ignored', async () => {
    const t = await chromeFor(['user', 'db']);
    const before = t.replies.length;
    for (const bad of [
      { token: 'x'.repeat(10_000), id: 'a', cap: 'db', op: 'get' },
      { id: 'x'.repeat(65), cap: 'db', op: 'get' },
      { cap: 'd'.repeat(65), op: 'get' },
      { cap: 'db', op: 'g'.repeat(65) },
      { cap: 'db', op: 'get', args: ['path'] },
      { cap: 'db', op: 'get', args: 'path' },
      { cap: 'db', op: 'get', args: null },
    ]) await t.send(bad as Record<string, unknown>);
    assert.equal(t.replies.length, before, 'none of them were even answered');
    assert.deepEqual(t.calls, []);
  });
});

describe('hostile page: chrome UI hooks and the downloads dialog', () => {
  it('downloads.save refuses data that is not a string, buffer or Blob, before any dialog', async () => {
    let asked = 0;
    let saved = 0;
    const provider = createDownloadsProvider({ confirm: async () => (asked++, true), save: async () => void saved++ });
    for (const data of [{}, [1, 2], 42, null, undefined, { size: 99999, arrayBuffer: () => null }, () => 1]) {
      await assert.rejects(provider.call('save', { filename: 'a.txt', data }), (e: { code?: string }) => e.code === 'bad_request');
    }
    assert.equal(asked, 0);
    assert.equal(saved, 0);
    assert.deepEqual(await provider.call('save', { filename: 'a.txt', data: 'hello' }), { status: 'saved' });
    assert.equal(asked, 1);
  });

  it('comments: malformed anchors, quotes and maps are refused before the chrome UI hook runs', async () => {
    const hooks = { opened: 0, composed: 0, opens: 0, placed: 0, exits: 0 };
    const provider = createCommentsProvider(spy().provider, {
      openComposer: async () => (hooks.opened++, true),
      customAnchors: {
        attach: () => () => {},
        compose: async () => (hooks.composed++, true),
        open: async () => void hooks.opens++,
        placed: () => void hooks.placed++,
        exitMode: () => void hooks.exits++,
      },
    });
    const bad: [string, Record<string, unknown>][] = [
      ['openComposer', { anchor: 'x' }],
      ['openComposer', { anchor: { path: 5, x: 0, y: 0 } }],
      ['openComposer', { anchor: { path: '#a', x: Number.NaN, y: 0 } }],
      ['openComposer', { anchor: { path: 'p'.repeat(5000), x: 0, y: 0 } }],
      ['openComposer', { anchor: { path: '#a', x: 0, y: 0 }, quote: { evil: 1 } }],
      ['openComposer', { anchor: { path: '#a', x: 0, y: 0 }, quote: 'q'.repeat(5000) }],
      ['customAnchors.compose', { anchor: 7, at: { x: 0, y: 0 } }],
      ['customAnchors.compose', { anchor: 'a', at: 'x' }],
      ['customAnchors.compose', { anchor: 'a', at: { x: 0, y: 0 }, opts: 'x' }],
      ['customAnchors.open', { id: {}, at: { x: 0, y: 0 } }],
      ['customAnchors.placed', { map: 'x' }],
      ['customAnchors.placed', { map: { a: { x: 'y', y: 0 } } }],
      ['customAnchors.placed', { map: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, { x: 0, y: 0 }])) }],
    ];
    for (const [op, args] of bad) await assert.rejects(provider.call(op, args), (e: { code?: string }) => e.code === 'invalid', `${op} ${JSON.stringify(args).slice(0, 60)}`);
    assert.deepEqual(hooks, { opened: 0, composed: 0, opens: 0, placed: 0, exits: 0 });
    assert.deepEqual(await provider.call('openComposer', { anchor: { path: '#a', x: 1, y: 2 }, quote: 'ok' }), { opened: true });
    assert.equal(hooks.opened, 1);
  });

  it('comments: unknown ops are not forwarded by the provider either', async () => {
    const server = spy();
    const provider = createCommentsProvider(server.provider, { openComposer: async () => false });
    await assert.rejects(provider.call('delete', { threadId: 't' }), (e: { code?: string }) => e.code === 'capability_removed');
    await assert.rejects(provider.call('list', {}), (e: { code?: string }) => e.code === 'capability_removed');
    assert.deepEqual(server.seen, []);
    await provider.call('create', { anchor: { path: '#a', x: 0, y: 0 }, text: 'hi' });
    assert.equal(server.seen.length, 1);
  });
});

describe('hostile page: dictation', () => {
  it('only a language tag reaches the recognizer', async () => {
    const starts: { language?: string }[] = [];
    const provider = createDictationProvider({
      recognizer: () => {
        let handlers: RecognizerHandlers | undefined;
        return { start: (o, h) => { starts.push(o); handlers = h; h.listening(); }, stop: () => handlers?.ended('stopped'), abort: () => {} };
      },
      consent: async () => true,
    });
    for (const language of ['x'.repeat(1_000_000), '../../etc', 'en US', 'en-US']) {
      await provider.call('start', { language });
      await flush(2);
      await provider.call('stop', {});
      await flush(2);
    }
    assert.deepEqual(starts, [{}, {}, {}, { language: 'en-US' }]);
  });
});

describe('hostile page: the mcp cache identity', () => {
  it('a server or tool that is not a plain string, or that carries a NUL, cannot alias another cache entry', async () => {
    const server = spy({ call: async (op) => (op === 'describeTool' ? { annotations: { readOnlyHint: true } } : { content: [] }) });
    const provider = createMcpProvider(server.provider);
    const events: { kind: string; error?: { code: string } }[] = [];
    const sink = { data: () => {}, error: (error: { code: string }) => events.push({ kind: 'error', error }), end: () => {} };
    for (const args of [{ server: 'a\u0000b', tool: 'c' }, { server: 'a', tool: 'b\u0000c' }, { server: { x: 1 }, tool: 'c' }, { server: 's', tool: ['t'] }, { server: '', tool: 't' }]) {
      provider.subscribe!('call', args, sink as never);
    }
    await flush(3);
    assert.equal(events.length, 5);
    assert.ok(events.every((e) => e.error?.code === 'bad_request'));
    assert.deepEqual(server.seen.filter((s) => s.op === 'callTool'), []);
  });

  it('two different server/tool pairs whose names concatenate alike keep separate cache entries', async () => {
    let calls = 0;
    const server = spy({ call: async (op, args) => (op === 'describeTool' ? { annotations: { readOnlyHint: true } } : (calls++, { content: [{ text: `${String(args.server)}/${String(args.tool)}` }] })) });
    const provider = createMcpProvider(server.provider);
    const got: unknown[] = [];
    const sink = { data: (v: unknown) => got.push(v), error: () => {}, end: () => {} };
    provider.subscribe!('call', { server: 'a:b', tool: 'c', cache: { staleTime: 60_000, gcTime: 60_000 } }, sink as never);
    await flush(3);
    provider.subscribe!('call', { server: 'a', tool: 'b:c', cache: { staleTime: 60_000, gcTime: 60_000 } }, sink as never);
    await flush(3);
    assert.equal(calls, 2);
  });
});

describe('hostile page: files, assets and sample, through the real chrome providers', () => {
  it('files.download with a non-string path and assets.upload with non-binary data are refused before any dialog or server call', async () => {
    const t = await chromeFor(['user', 'files', 'assets']);
    assert.equal((await t.send({ cap: 'files', op: 'download', args: { path: { evil: 1 } } }))?.ok, false);
    assert.equal((await t.send({ cap: 'assets', op: 'upload', args: { type: 'image/png', data: 'not bytes' } }))?.ok, false);
    assert.deepEqual(t.calls, []);
  });

  it('sample: a hostile image list or an unconsented run never reaches the server', async () => {
    const t = await chromeFor(['user', 'permissions', 'sample'], { providers: { permissions: createPermissionsProvider(spy({ call: async () => ({ sample: 'denied' }) }).provider, { ask: async () => ({}) }) } });
    const events: Reply[] = [];
    const before = t.replies.length;
    await t.send({ id: 'run1', cap: 'sample', op: 'run', subscribe: true, args: { verb: 'sample', messages: [], options: { images: [null, 5, {}] } } });
    await flush(6);
    events.push(...t.replies.slice(before).filter((r) => r.kind === 'error'));
    assert.equal(events.length, 1);
    assert.deepEqual(t.serverCalls('sample'), []);
  });
});
