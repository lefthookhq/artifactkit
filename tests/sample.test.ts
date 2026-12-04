/**
 * `sample` end to end: a page calls `claude.use("sample")`; the real bridge, capability host, chrome
 * provider (consent, cache), API handler and server module carry it to a scripted `Sampler`, and the
 * Anthropic adapter over a fake `fetch` for one full loop with a page tool.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createAnthropicSampler } from '../src/adapters/anthropic/sampler.ts';
import { createApiHandler } from '../src/http/api.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { consentFromPermissions, createPermissionsProvider, createSampleProvider } from '../src/browser/providers/index.ts';
import { SampleFailure } from '../src/domain/sample/sample.ts';
import type { Sampler, SamplerOptions, SamplerResult } from '../src/ports/index.ts';
import { openAs } from './runtime-harness.ts';
import { makeArtifact, openPage, until, type Env } from './tier3-harness.ts';

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CAPS = { sample: {} };

interface Scripted { sampler: Sampler; calls: { messages: readonly { role: string; content: string }[]; options: SamplerOptions }[] }
function scripted(run: (messages: readonly { role: string; content: string }[], o: SamplerOptions, n: number) => Promise<Partial<SamplerResult> & { text: string }>, caps: Partial<Sampler['capabilities']> = {}): Scripted {
  const calls: Scripted['calls'] = [];
  return {
    calls,
    sampler: {
      capabilities: { tools: true, images: true, maxToolRounds: 4, ...caps },
      async complete(messages, options) {
        calls.push({ messages, options });
        const r = await run(messages, options, calls.length);
        return { truncated: false, modelTierApplied: options.modelTier, ...r };
      },
    },
  };
}
const streams = (o: SamplerOptions, pieces: string[]) => {
  let text = '';
  for (const delta of pieces) { text += delta; o.onText?.({ text, delta }); }
  return text;
};

const wiring = (over: Partial<Parameters<typeof createSampleProvider>[1]> = {}) => {
  const asked: number[] = [];
  const clock = { now: 0 };
  return {
    asked,
    clock,
    wrap: {
      sample: (inner: Parameters<typeof createSampleProvider>[0]) =>
        createSampleProvider(inner, { consent: async () => (asked.push(1), true), now: () => clock.now, pollWaitMs: 100, ...over }),
    },
  };
};

const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);

describe('sample availability', () => {
  it('resolves null with no Sampler wired, for a viewer below interact, for an anonymous visitor and when undeclared', async () => {
    const none = await makeArtifact({}, CAPS);
    const w = wiring();
    const a = await openPage(none.env, none.id, 'tok_admin', w.wrap);
    assert.equal(await a.claude.use('sample'), null, 'no Sampler: the capability is simply absent');

    const s = scripted(async () => ({ text: 'x' }));
    const wired = await makeArtifact({ sampler: s.sampler }, CAPS);
    const view = await openPage(wired.env, wired.id, 'tok_view', w.wrap);
    assert.equal(await view.claude.use('sample'), null, 'a viewer cannot spend the host key');
    const contrib = await openPage(wired.env, wired.id, 'tok_contrib', w.wrap);
    assert.equal(typeof (await contrib.claude.use('sample')), 'function');
    const undeclared = await makeArtifact({ sampler: s.sampler }, { user: {} });
    const u = await openPage(undeclared.env, undeclared.id, 'tok_admin', w.wrap);
    assert.equal(await u.claude.use('sample'), null);
    for (const p of [a, view, contrib, u]) p.close();
  });
});

describe('sample through the page', () => {
  it('streams: onText gets the whole text and the delta, the promise resolves with the same text, and the tier is reported', async () => {
    const s = scripted(async (_m, o) => { const text = streams(o, ['One ', 'two ', 'three']); await pause(10); return { text, modelTierApplied: 'quick' }; });
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    const w = wiring();
    const page = await openPage(env, id, 'tok_contrib', w.wrap);
    const sample = await page.claude.use('sample');
    const seen: { text: string; delta: string }[] = [];
    const r = await sample('Say three words', { modelTier: 'quick', onText: (u: { text: string; delta: string }) => seen.push(u) });
    assert.deepEqual([r.text, r.truncated, r.modelTierApplied], ['One two three', false, 'quick']);
    assert.ok(seen.length >= 1);
    let acc = '';
    for (const u of seen) { assert.equal(u.text, acc + u.delta, 'text equals the previous text plus the delta'); assert.ok(u.delta.length > 0); acc = u.text; }
    assert.equal(seen[seen.length - 1]?.text, r.text, 'the last onText carries exactly the result');
    assert.deepEqual(s.calls[0]?.messages, [{ role: 'user', content: 'Say three words' }]);
    assert.equal(s.calls[0]?.options.modelTier, 'quick');
    page.close();
  });

  it('consent: asked once, on the first call; a no is final for the view and the model is never reached', async () => {
    const s = scripted(async () => ({ text: 'x' }));
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    const asked: number[] = [];
    const page = await openPage(env, id, 'tok_contrib', { sample: (inner) => createSampleProvider(inner, { consent: async () => (asked.push(1), false), pollWaitMs: 50 }) });
    const sample = await page.claude.use('sample');
    assert.equal(await codeOf(sample('a')), 'not_granted');
    assert.equal(await codeOf(sample('b', { cache: false })), 'not_granted');
    assert.deepEqual(asked, [1], 'asked once');
    assert.equal(s.calls.length, 0);
    page.close();
  });

  it('an abort in the same synchronous block sends nothing and asks nothing; later aborts reject cancelled with the part streamed', async () => {
    let started!: () => void;
    const gate = new Promise<void>((r) => (started = r));
    const s = scripted(async (_m, o) => {
      streams(o, ['partial ']);
      started();
      await new Promise((_, reject) => o.signal?.addEventListener('abort', () => reject(new SampleFailure('cancelled', 'x', 'partial ')), { once: true }));
      return { text: 'never' };
    });
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    const w = wiring();
    const page = await openPage(env, id, 'tok_contrib', w.wrap);
    const sample = await page.claude.use('sample');
    const quick = new AbortController();
    const p1 = sample('never sent', { signal: quick.signal });
    quick.abort();
    assert.equal(await codeOf(p1), 'cancelled');
    assert.equal(w.asked.length, 0, 'no consent prompt for a call that never left');
    assert.equal(s.calls.length, 0);

    const ctl = new AbortController();
    const shown: string[] = [];
    const p2 = sample('stream then stop', { signal: ctl.signal, onText: (u: { text: string }) => shown.push(u.text) });
    await gate;
    await until(() => shown.length > 0, 'the first text');
    ctl.abort();
    const e = await p2.catch((x: { code: string; text?: string }) => x);
    assert.deepEqual([e.code, e.text], ['cancelled', 'partial ']);
    await until(() => s.calls[0]?.options.signal?.aborted, 'the server run to be told to stop');
    const reused = await codeOf(sample('again', { signal: ctl.signal }));
    assert.equal(reused, 'cancelled', 'an aborted signal stays aborted');
    page.close();
  });

  it('cache: a repeat replays with onText once and no new run; cache false, refresh and expiry ask again; a different tier is a different call', async () => {
    let n = 0;
    const s = scripted(async (_m, o) => ({ text: streams(o, [`answer ${++n}`]) }));
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    const w = wiring();
    const page = await openPage(env, id, 'tok_contrib', w.wrap);
    const sample = await page.claude.use('sample');
    assert.equal((await sample('same')).text, 'answer 1');
    const replay: string[] = [];
    assert.equal((await sample('same', { onText: (u: { text: string; delta: string }) => replay.push(`${u.text}|${u.delta}`) })).text, 'answer 1');
    assert.deepEqual(replay, ['answer 1|answer 1'], 'a cached answer is one call whose text and delta are both the whole answer');
    assert.equal(s.calls.length, 1);
    assert.equal((await sample('same', { cache: false })).text, 'answer 2', 'cache:false always asks');
    assert.equal((await sample('same')).text, 'answer 1', 'and stored nothing');
    assert.equal((await sample('same', { modelTier: 'quick' })).text, 'answer 3', 'the tier is part of the key');
    assert.equal((await sample('same', { cache: { refresh: true } })).text, 'answer 4', 'refresh asks now and overwrites');
    assert.equal((await sample('same')).text, 'answer 4');
    w.clock.now += 6 * 60_000;
    assert.equal((await sample('same')).text, 'answer 5', 'five minutes is the default window');
    assert.equal((await sample('same', { cache: { gcTime: 3_600_000 } })).text, 'answer 5', 'a longer window from the asking call is capped by the stored entry, which was stored with the default');
    assert.equal(w.asked.length, 1, 'consent is still asked once');
    page.close();
  });

  it('two identical calls at once share one run', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const s = scripted(async (_m, o) => { streams(o, ['x']); await hold; return { text: 'x' }; });
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    const page = await openPage(env, id, 'tok_contrib', wiring().wrap);
    const sample = await page.claude.use('sample');
    const a = sample('shared');
    const b = sample('shared');
    await until(() => s.calls.length === 1, 'the one run');
    await pause(60);
    release();
    assert.deepEqual([(await a).text, (await b).text], ['x', 'x']);
    assert.equal(s.calls.length, 1);
    page.close();
  });

  it('sample.json parses the reply and rejects invalid_json with the raw text; a failed parse is not cached', async () => {
    let reply = 'Here: {"tags":["a","b"]} done';
    const s = scripted(async (_m, o) => ({ text: streams(o, [reply]) }));
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    const page = await openPage(env, id, 'tok_contrib', wiring().wrap);
    const sample = await page.claude.use('sample');
    assert.deepEqual(await sample.json('tags?'), { tags: ['a', 'b'] });
    assert.equal(s.calls[0]?.options.json, true, 'the model is told the reply is machine-parsed');
    reply = 'sorry, no';
    const e = await sample.json('again?', { cache: true }).catch((x: { code: string; text: string }) => x);
    assert.deepEqual([e.code, e.text], ['invalid_json', 'sorry, no']);
    reply = '[1,2]';
    assert.deepEqual(await sample.json('again?'), [1, 2], 'the failure was not stored, so "try again" really asks again');
    assert.equal(s.calls.length, 3);
    page.close();
  });

  it('page tools run IN the page: the model asks, execute runs with the arguments it chose, the result goes back, a throw is an error result', async () => {
    const s = scripted(async (_m, o) => {
      assert.ok(o.runTool, 'tools were offered');
      const a = await o.runTool({ id: 'c1', name: 'get_volume', input: { track: 'bass' } }, new AbortController().signal);
      const b = await o.runTool({ id: 'c2', name: 'explode', input: {} }, new AbortController().signal);
      return { text: streams(o, [`bass=${a.content}; explode=${b.content}`]) };
    });
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    const page = await openPage(env, id, 'tok_contrib', wiring().wrap);
    const sample = await page.claude.use('sample');
    const seenInput: unknown[] = [];
    const r = await sample('mix?', {
      modelTier: 'quick',
      tools: [
        { name: 'get_volume', description: 'Reads a volume', inputSchema: { type: 'object', properties: { track: { type: 'string' } } }, execute: (input: { track: string }, ctx: { signal: AbortSignal }) => { seenInput.push([input, ctx.signal.aborted]); return { volume: -3 }; } },
        { name: 'explode', description: 'Always fails', execute: () => { throw new Error('boom'); } },
      ],
    });
    assert.deepEqual(seenInput, [[{ track: 'bass' }, false]]);
    assert.equal(r.text, 'bass={"volume":-3}; explode=Error: boom');
    const offered = s.calls[0]?.options.tools;
    assert.deepEqual(offered?.map((t) => t.name), ['get_volume', 'explode']);
    assert.ok(!JSON.stringify(offered).includes('execute'), 'only name, description and schema cross');
    assert.equal((await sample.limits()).tools?.maxCount, 16);
    page.close();
  });

  it('tools are never cached; cache with tools is invalid_request; a Sampler without tools says tools_unavailable', async () => {
    let n = 0;
    const s = scripted(async (_m, o) => ({ text: streams(o, [`t${++n}`]) }));
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    const page = await openPage(env, id, 'tok_contrib', wiring().wrap);
    const sample = await page.claude.use('sample');
    const tools = [{ name: 'a', description: 'd', execute: () => 1 }];
    assert.equal((await sample('go', { tools })).text, 't1');
    assert.equal((await sample('go', { tools })).text, 't2', 'a call with tools is never stored');
    assert.equal(await codeOf(sample('go', { tools, cache: true })), 'invalid_request');
    assert.equal(await codeOf(sample('go', { tools: [{ name: 'a', description: 'd' }] })), 'invalid_request', 'execute is required');
    page.close();

    const plain = scripted(async () => ({ text: 'x' }), { tools: false });
    const b = await makeArtifact({ sampler: plain.sampler }, CAPS);
    const p2 = await openPage(b.env, b.id, 'tok_contrib', wiring().wrap);
    const s2 = await p2.claude.use('sample');
    assert.equal(await codeOf(s2('go', { tools })), 'tools_unavailable');
    assert.equal((await s2.limits()).tools, undefined, 'limits reports tools only where they run');
    p2.close();
  });

  it('a page bug is invalid_request and nothing was sent', async () => {
    const s = scripted(async () => ({ text: 'x' }));
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    const page = await openPage(env, id, 'tok_contrib', wiring().wrap);
    const sample = await page.claude.use('sample');
    for (const [input, options] of [
      ['', undefined], [{ prompt: 'old form' }, undefined], [[], undefined], [[{ role: 'assistant', content: 'x' }], undefined],
      ['ok', 'not an object'], ['ok', new AbortController()], ['ok', { signal: new AbortController() }], ['ok', { onText: 'f' }],
      ['ok', { modelTier: 'huge' }], ['ok', { cache: 'sometimes' }], ['ok', { cache: { gcTime: 0 } }], ['ok', { images: 'url' }], ['ok', { tools: 'x' }],
    ] as const) assert.equal(await codeOf(sample(input, options)), 'invalid_request', JSON.stringify([input, String(options)]).slice(0, 60));
    assert.equal(await codeOf(sample('x'.repeat(262_145))), 'prompt_too_large');
    assert.equal(s.calls.length, 0);
    const hint = await sample('ok', new AbortController()).catch((e: { message: string }) => e.message);
    assert.match(hint, /signal/, 'the message names the option you probably meant');
    page.close();
  });

  it('failures keep their code and the text you may keep; anything unrecognised is upstream_error with no detail leaked', async () => {
    const s = scripted(async (_m, o, n) => {
      streams(o, ['got this far']);
      if (n === 1) throw new SampleFailure('rate_limited', 'slow down', 'got this far');
      if (n === 2) throw new SampleFailure('refused', 'declined', 'withdrawn');
      throw new Error('internal: db password=hunter2');
    });
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    const page = await openPage(env, id, 'tok_contrib', wiring().wrap);
    const sample = await page.claude.use('sample');
    const e1 = await sample('a', { cache: false }).catch((e: { code: string; text?: string }) => e);
    assert.deepEqual([e1.code, e1.text], ['rate_limited', 'got this far']);
    const e2 = await sample('b', { cache: false }).catch((e: { code: string; text?: string }) => e);
    assert.deepEqual([e2.code, e2.text], ['refused', undefined]);
    const e3 = await sample('c', { cache: false }).catch((e: { code: string; message: string; text?: string }) => e);
    assert.equal(e3.code, 'upstream_error');
    assert.ok(!e3.message.includes('hunter2'));
    assert.equal(e3.text, 'got this far');
    page.close();
  });
});

describe('sample consent through the permissions record', () => {
  it('the declared capability reads prompt; the viewer\'s answer is recorded on the server, so a no stands on the next load and a yes is not asked again', async () => {
    const s = scripted(async (_m, o) => ({ text: streams(o, ['hi']) }));
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    const dialogs: (readonly string[])[] = [];
    const open = async (answer: boolean) => {
      let permissions!: ReturnType<typeof createPermissionsProvider>;
      const page = await openPage(env, id, 'tok_contrib', {
        permissions: (inner) => (permissions = createPermissionsProvider(inner, { ask: async (names) => (dialogs.push(names), Object.fromEntries(names.map((n) => [n, answer]))) })),
        sample: (inner) => createSampleProvider(inner, { consent: consentFromPermissions({ call: (op, args) => permissions.call(op, args) }, 'sample'), pollWaitMs: 50 }),
      });
      return { page, claude: page.claude, permissions };
    };

    const a = await open(false);
    const perms = await a.claude.use('permissions');
    assert.equal(await perms.state('sample'), 'prompt', 'declared, and spends the host key: asks first');
    const sample = await a.claude.use('sample');
    assert.equal(await codeOf(sample('x')), 'not_granted');
    assert.equal(await perms.state('sample'), 'denied');
    assert.equal(s.calls.length, 0);
    a.page.close();

    const b = await open(true);
    const sample2 = await b.claude.use('sample');
    assert.equal(await codeOf(sample2('x')), 'not_granted', 'the recorded no stands on the next load, and nobody was asked again');
    assert.equal(dialogs.length, 1);
    b.page.close();

    const fresh = await makeArtifact({ sampler: s.sampler }, CAPS);
    const dialogs2: (readonly string[])[] = [];
    let p2!: ReturnType<typeof createPermissionsProvider>;
    const page = await openPage(fresh.env, fresh.id, 'tok_contrib', {
      permissions: (inner) => (p2 = createPermissionsProvider(inner, { ask: async (names) => (dialogs2.push(names), Object.fromEntries(names.map((n) => [n, true]))) })),
      sample: (inner) => createSampleProvider(inner, { consent: consentFromPermissions({ call: (op, args) => p2.call(op, args) }, 'sample'), pollWaitMs: 50 }),
    });
    const sample3 = await page.claude.use('sample');
    assert.equal((await sample3('ok')).text, 'hi');
    assert.deepEqual(dialogs2, [['sample']]);
    assert.equal(await (await page.claude.use('permissions')).state('sample'), 'granted');
    page.close();
  });
});

describe('sample on the server: budgets and ownership', () => {
  const useApi = (env: Env, options: Record<string, unknown>) => {
    env.api = createApiHandler({ deps: env.deps, auth: anonymousAuth('u_sean'), baseUrl: 'https://kit.test', capabilities: options as never });
  };
  const call = (env: Env, id: string, token: string, op: string, args: Record<string, unknown>) =>
    env.api(new Request(`https://kit.test/api/artifacts/${id}/cap/sample`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ op, args }) }));

  it('a flood is rate_limited, never queued without bound; two run at once and a few wait their turn', async () => {
    let live = 0;
    let peak = 0;
    const gates: (() => void)[] = [];
    const s = scripted(async () => { live++; peak = Math.max(peak, live); await new Promise<void>((r) => gates.push(r)); live--; return { text: 'x' }; });
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    useApi(env, { sample: { perMinute: 600, burst: 100, concurrent: 2, queued: 3 } });
    const start = async (n: number) => call(env, id, 'tok_contrib', 'start', { messages: `q${n}` });
    const results = [];
    for (let i = 0; i < 6; i++) results.push((await start(i)).status);
    assert.deepEqual(results, [200, 200, 200, 200, 200, 429], '2 running + 3 waiting, the sixth is refused');
    await until(() => peak === 2 && live === 2, 'two running');
    assert.equal(s.calls.length, 2, 'the others wait their turn');
    gates.shift()?.();
    await until(() => s.calls.length === 3, 'a waiting run to start when a slot frees');
    assert.ok(peak <= 2, 'never more than two at once');
    while (gates.length || live) { gates.shift()?.(); await pause(5); }
    const flood = await call(env, id, 'tok_admin', 'start', { messages: 'other viewer' });
    assert.equal(flood.status, 200, 'the budget is per viewer');
  });

  it('a rate budget refuses past its burst with a retry hint', async () => {
    const s = scripted(async () => ({ text: 'x' }));
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    useApi(env, { sample: { perMinute: 1, burst: 2 } });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await call(env, id, 'tok_contrib', 'start', { messages: `q${i}` })).status);
    assert.deepEqual(statuses, [200, 200, 429, 429]);
  });

  it('a run belongs to its viewer: another principal cannot poll, answer a tool call or cancel it', async () => {
    const s = scripted(async (_m, o) => { await new Promise((r) => o.signal?.addEventListener('abort', r)); return { text: 'x' }; });
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    const { run } = (await (await call(env, id, 'tok_contrib', 'start', { messages: 'mine' })).json() as { result: { run: string } }).result;
    for (const op of ['poll', 'toolResult']) assert.equal((await call(env, id, 'tok_admin', op, { run, after: 0, id: 'x' })).status, 400, `${op} as someone else`);
    await call(env, id, 'tok_admin', 'cancel', { run });
    await pause(30);
    assert.equal(s.calls[0]?.options.signal?.aborted, false, 'someone else cannot cancel it');
    await call(env, id, 'tok_contrib', 'cancel', { run });
    await until(() => s.calls[0]?.options.signal?.aborted, 'the owner to cancel');
  });

  it('a run nobody polls is stopped by the idle watchdog, so a closed tab cannot keep spending the key', async () => {
    const s = scripted(async (_m, o) => { await new Promise((r) => o.signal?.addEventListener('abort', r)); return { text: 'x' }; });
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    useApi(env, { sample: { idleMs: 60 } });
    await call(env, id, 'tok_contrib', 'start', { messages: 'abandoned' });
    await until(() => s.calls[0]?.options.signal?.aborted, 'the watchdog');
  });

  it('images need the declaration and a sampler that can send them; limits reports them only then; bad files are image_rejected', async () => {
    const s = scripted(async () => ({ text: 'a cat' }));
    const png = 'iVBORw0KGgo=';
    const plain = await makeArtifact({ sampler: s.sampler }, CAPS);
    const declared = await makeArtifact({ sampler: s.sampler }, { sample: { images: true } });
    const blind = await makeArtifact({ sampler: scripted(async () => ({ text: 'x' }), { images: false }).sampler }, { sample: { images: true } });
    const limits = async (m: typeof plain) => ((await (await call(m.env, m.id, 'tok_contrib', 'limits', {})).json()) as { result: { images?: { mediaTypes: string[] } } }).result;
    assert.equal((await limits(plain)).images, undefined);
    assert.equal((await limits(blind)).images, undefined, 'declared, but this host cannot send images');
    assert.deepEqual((await limits(declared)).images?.mediaTypes, ['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
    const start = (m: typeof plain, images: unknown) => call(m.env, m.id, 'tok_contrib', 'start', { messages: 'what?', options: { images } });
    const body = async (r: Response) => ((await r.json()) as { cap?: { code: string } }).cap?.code;
    assert.equal(await body(await start(plain, [{ mediaType: 'image/png', data: png }])), 'images_unavailable');
    assert.equal(await body(await start(declared, [{ mediaType: 'image/svg+xml', data: png }])), 'image_rejected');
    assert.equal(await body(await start(declared, [{ mediaType: 'image/png', data: '!!!not base64' }])), 'image_rejected');
    assert.equal(await body(await start(declared, Array.from({ length: 5 }, () => ({ mediaType: 'image/png', data: png })))), 'image_rejected');
    assert.equal((await start(declared, [{ mediaType: 'image/png', data: png }])).status, 200);
    await until(() => s.calls[0]?.options.images?.length === 1, 'the image to reach the sampler');
  });

  it('through the page: a Blob is prepared by the chrome and reaches the model as base64', async () => {
    const s = scripted(async (_m, o) => ({ text: streams(o, [`saw ${o.images?.length ?? 0}`]) }));
    const { env, id } = await makeArtifact({ sampler: s.sampler }, { sample: { images: true } });
    const page = await openPage(env, id, 'tok_contrib', wiring().wrap);
    const sample = await page.claude.use('sample');
    const r = await sample('describe', { images: new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }) });
    assert.equal(r.text, 'saw 1');
    assert.equal(s.calls[0]?.options.images?.[0]?.mediaType, 'image/png');
    assert.equal(s.calls[0]?.options.images?.[0]?.data, 'iVBORw==');
    assert.equal(await codeOf(sample('x', { images: new Blob(['x'], { type: 'text/plain' }) })), 'image_rejected');
    page.close();
  });
});

describe('sample over the Anthropic adapter, end to end', () => {
  it('a page tool round trip: the model streams, asks for a page function, the page answers, the model finishes', async () => {
    const events = (blocks: Record<string, unknown>[], stop: string) => [{ type: 'message_start' }, ...blocks, { type: 'message_delta', delta: { stop_reason: stop } }, { type: 'message_stop' }];
    const wire = (e: Record<string, unknown>[]) => new Response(e.map((x) => `data: ${JSON.stringify(x)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    const bodies: Record<string, unknown>[] = [];
    const replies = [
      wire(events([
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking. ' } },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu1', name: 'get_count', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"list":"todo"}' } },
      ], 'tool_use')),
      wire(events([
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'You have 7 items.' } },
      ], 'end_turn')),
    ];
    const sampler = createAnthropicSampler({
      apiKey: 'sk-host-key',
      models: { quick: 'q', default: 'd', complex: 'c' },
      fetch: (async (_u: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>); return (replies.shift() as Response); }) as unknown as typeof fetch,
    });
    const { env, id } = await makeArtifact({ sampler }, CAPS);
    const page = await openPage(env, id, 'tok_contrib', wiring().wrap);
    const sample = await page.claude.use('sample');
    const progress: string[] = [];
    const r = await sample('How many todos?', {
      modelTier: 'quick',
      onText: (u: { text: string }) => progress.push(u.text),
      tools: [{ name: 'get_count', description: 'Counts items in a list', inputSchema: { type: 'object', properties: { list: { type: 'string' } } }, execute: (i: { list: string }) => (i.list === 'todo' ? 7 : 0) }],
    });
    assert.equal(r.text, 'Checking. \n\nYou have 7 items.');
    assert.ok(progress.length >= 1 && progress[progress.length - 1] === r.text);
    assert.equal(bodies[0]?.model, 'q');
    assert.equal(JSON.stringify(bodies).includes('sk-host-key'), false, 'the key never travels in a body');
    const second = (bodies[1]?.messages as { content: { type: string; content?: string }[] }[]).at(-1)?.content[0];
    assert.deepEqual(second, { type: 'tool_result', tool_use_id: 'tu1', content: '7', is_error: false });
    page.close();
  });
});

void openAs;

describe('sample frees the host subscription slot', () => {
  const doneEvent = { type: 'done', text: 'hi', truncated: false, modelTierApplied: 'quick' };
  const fakeInner = (): Parameters<typeof createSampleProvider>[0] => ({
    async call(op) {
      if (op === 'start') return { run: 'r1' };
      if (op === 'poll') { await pause(15); return { cursor: 1, items: [doneEvent], done: true }; }
      return null;
    },
  });
  const listen = () => {
    const events: string[] = [];
    let ended!: () => void;
    const finished = new Promise<void>((r) => (ended = r));
    return { events, finished, sink: { data: (v: unknown) => void events.push(`data:${(v as { type: string }).type}`), error: () => void events.push('error'), end: () => { events.push('end'); ended(); } } };
  };
  const args = { messages: [{ role: 'user', content: 'hello' }], options: { cache: { enabled: true, gcTimeMs: 60_000, refresh: false } } };
  const settle = (l: ReturnType<typeof listen>) => Promise.race([l.finished, pause(500)]);

  it('ends the subscription after a successful run, after a cache hit, and for a call that joined a running one', async () => {
    const provider = createSampleProvider(fakeInner(), { consent: async () => true, pollWaitMs: 50 });
    const first = listen();
    const joined = listen();
    provider.subscribe!('run', args, first.sink);
    await pause(1);
    provider.subscribe!('run', args, joined.sink);
    await Promise.all([settle(first), settle(joined)]);
    assert.equal(first.events.at(-1), 'end', `the running call ended: ${first.events}`);
    assert.equal(joined.events.at(-1), 'end', `the joined call ended: ${joined.events}`);
    const hit = listen();
    provider.subscribe!('run', args, hit.sink);
    await settle(hit);
    assert.deepEqual(hit.events.filter((e) => e !== 'data:text'), ['data:done', 'end'], 'the cached answer is followed by an end');
  });

  it('64 successful calls do not exhaust the host subscription cap', async () => {
    const s = scripted(async () => ({ text: 'x' }));
    const { env, id } = await makeArtifact({ sampler: s.sampler }, CAPS);
    env.api = createApiHandler({ deps: env.deps, auth: anonymousAuth('u_sean'), baseUrl: 'https://kit.test', capabilities: { sample: { perMinute: 6000, burst: 200 } } as never });
    const w = wiring();
    const page = await openPage(env, id, 'tok_contrib', w.wrap);
    const sample = await page.claude.use('sample');
    for (let i = 0; i < 66; i++) assert.equal((await sample(`q${i}`, { cache: false })).text, 'x', `call ${i}`);
    page.close();
  });
});
