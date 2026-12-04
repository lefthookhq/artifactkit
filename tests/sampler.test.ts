/**
 * `sample`'s domain rules and the Anthropic `Sampler` adapter. The adapter is exercised against a fake
 * `fetch` that streams Server-Sent Events, so nothing here reaches the network.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createAnthropicSampler } from '../src/adapters/anthropic/sampler.ts';
import { validateCapabilities } from '../src/domain/capability/registry.ts';
import { MAX_PROMPT_BYTES, SampleFailure, parseSampleJson, validateCache, validateInput, validateSampleConfig, validateToolSpecs } from '../src/domain/sample/sample.ts';

describe('sample domain rules', () => {
  it('input is a prompt or turns that start and end on user, within 256 KiB', () => {
    assert.deepEqual(validateInput('hi'), [{ role: 'user', content: 'hi' }]);
    assert.equal(validateInput([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }]).length, 3);
    assert.equal(validateInput([{ role: 'user', content: 'rules' }, { role: 'user', content: 'ask' }]).length, 2, 'consecutive same-role turns are fine');
    const code = (v: unknown) => { try { validateInput(v); return 'ok'; } catch (e) { return (e as SampleFailure).code; } };
    assert.equal(code(''), 'invalid_request');
    assert.equal(code({ prompt: 'x' }), 'invalid_request', 'the 0.2 object form');
    assert.equal(code([]), 'invalid_request');
    assert.equal(code([{ role: 'assistant', content: 'x' }]), 'invalid_request');
    assert.equal(code([{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }]), 'invalid_request');
    assert.equal(code([{ role: 'system', content: 'x' }]), 'invalid_request');
    assert.equal(code([{ role: 'user', content: '' }]), 'invalid_request');
    assert.equal(code('x'.repeat(MAX_PROMPT_BYTES + 1)), 'prompt_too_large');
    assert.equal(code([{ role: 'user', content: 'x'.repeat(MAX_PROMPT_BYTES) }, { role: 'user', content: 'y' }]), 'prompt_too_large', 'the turns are summed');
    assert.equal(code('é'.repeat(MAX_PROMPT_BYTES / 2 + 1)), 'prompt_too_large', 'bytes, not characters');
  });

  it('tool specs carry a name, a description and a schema; nothing else crosses', () => {
    const [t] = validateToolSpecs([{ name: 'get_track', description: 'Reads a track', inputSchema: { type: 'object', properties: {} }, execute: () => 1 }]);
    assert.deepEqual(Object.keys(t ?? {}).sort(), ['description', 'inputSchema', 'name'], 'execute never crosses');
    const code = (v: unknown) => { try { validateToolSpecs(v); return 'ok'; } catch (e) { return (e as SampleFailure).code; } };
    assert.equal(code([{ name: 'bad name', description: 'd' }]), 'invalid_request');
    assert.equal(code([{ name: 'a', description: 'd' }, { name: 'a', description: 'd' }]), 'invalid_request');
    assert.equal(code([{ name: 'a' }]), 'invalid_request');
    assert.equal(code([{ name: 'a', description: 'x'.repeat(1025) }]), 'invalid_request');
    assert.equal(code([{ name: 'a', description: 'd', inputSchema: { type: 'string' } }]), 'invalid_request');
    assert.equal(code([{ name: 'a', description: 'd', inputSchema: { type: 'object', big: 'x'.repeat(4100) } }]), 'invalid_request');
    assert.equal(code(Array.from({ length: 17 }, (_, i) => ({ name: `t${i}`, description: 'd' }))), 'invalid_request');
    assert.equal(code('nope'), 'invalid_request');
  });

  it('cache: on for five minutes by default, false stores nothing, gcTime must be positive and caps at 24 h', () => {
    assert.deepEqual(validateCache(undefined), { enabled: true, gcTimeMs: 300_000, refresh: false });
    assert.equal(validateCache(false).enabled, false);
    assert.equal(validateCache({ gcTime: 10 * 86_400_000 }).gcTimeMs, 86_400_000);
    assert.equal(validateCache({ gcTime: 1000, refresh: true }).refresh, true);
    for (const bad of [{ gcTime: 0 }, { gcTime: -1 }, { gcTime: 'x' }, 'yes', 7, { refresh: 'y' }]) assert.throws(() => validateCache(bad), (e: SampleFailure) => e.code === 'invalid_request');
  });

  it('sample.json reads the reply tolerantly: whole, one code fence, or first-to-last bracket; two values or buried JSON are not accepted', () => {
    const ok = (t: string) => { const r = parseSampleJson(t); return r.ok ? r.value : 'FAIL'; };
    assert.deepEqual(ok('{"a":1}'), { a: 1 });
    assert.deepEqual(ok('  [1,2]  '), [1, 2]);
    assert.deepEqual(ok('Here you go:\n```json\n{"a":[1]}\n```\nEnjoy'), { a: [1] });
    assert.deepEqual(ok('Sure. {"a":1} Hope that helps.'), { a: 1 });
    assert.equal(ok('{"a":1} and {"b":2}'), 'FAIL');
    assert.equal(ok('the answer is the number 42, as in {not json}'), 'FAIL');
    assert.equal(ok('no json here'), 'FAIL');
    assert.equal(ok('42'), 42, 'any JSON value may come back');
  });

  it('the declaration: {} or { images: true }, nothing else; planned-capability refusal is gone for sample', () => {
    assert.deepEqual(validateSampleConfig({}), {});
    assert.deepEqual(validateSampleConfig({ images: true }), { images: true });
    assert.throws(() => validateSampleConfig({ images: 'yes' }), /true or false/);
    assert.throws(() => validateSampleConfig({ model: 'x' }), /unknown option/);
    assert.deepEqual(validateCapabilities({ sample: { images: true } }), { sample: { images: true } });
  });
});

/* ── the adapter ───────────────────────────────────────────────────────── */

type Ev = Record<string, unknown>;
const text = (index: number, ...pieces: string[]): Ev[] => [
  { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
  ...pieces.map((t) => ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: t } })),
  { type: 'content_block_stop', index },
];
const toolUse = (index: number, id: string, name: string, ...json: string[]): Ev[] => [
  { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } },
  ...json.map((p) => ({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: p } })),
  { type: 'content_block_stop', index },
];
const turn = (blocks: Ev[], stop: string): Ev[] => [{ type: 'message_start', message: {} }, ...blocks, { type: 'message_delta', delta: { stop_reason: stop } }, { type: 'message_stop' }];

/** An SSE response delivered in awkward chunks, as a network does. */
const sse = (events: Ev[], chunk = 7): Response => {
  const body = events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const bytes = new TextEncoder().encode(body);
  return new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += chunk) c.enqueue(bytes.subarray(i, i + chunk)); c.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
};

interface Seen { url: string; headers: Record<string, string>; body: Record<string, unknown> }
function fakeFetch(responses: (Response | ((signal: AbortSignal | undefined) => Response | Promise<Response>))[]) {
  const seen: Seen[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    const next = responses[Math.min(seen.length - 1, responses.length - 1)];
    return typeof next === 'function' ? next(init.signal ?? undefined) : (next as Response).clone();
  }) as unknown as typeof fetch;
  return { fn, seen };
}

const MODELS = { quick: 'model-q', default: 'model-d', complex: 'model-c' } as const;
const sampler = (f: typeof fetch, extra: Partial<Parameters<typeof createAnthropicSampler>[0]> = {}) =>
  createAnthropicSampler({ apiKey: 'sk-test-secret', models: MODELS, fetch: f, baseUrl: 'https://api.example.test', ...extra });
const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e: SampleFailure) => e.code);

describe('the Anthropic sampler adapter', () => {
  it('streams: text is the whole answer so far, delta is the new part, the last call equals the result', async () => {
    const { fn, seen } = fakeFetch([sse(turn(text(0, 'Hel', 'lo, ', 'world'), 'end_turn'))]);
    const calls: { text: string; delta: string }[] = [];
    const r = await sampler(fn).complete([{ role: 'user', content: 'hi' }], { modelTier: 'quick', onText: (u) => calls.push(u) });
    assert.equal(r.text, 'Hello, world');
    assert.equal(r.truncated, false);
    assert.equal(r.modelTierApplied, 'quick');
    assert.equal(r.modelApplied, undefined);
    assert.deepEqual(calls.map((c) => c.delta), ['Hel', 'lo, ', 'world']);
    let acc = '';
    for (const c of calls) { assert.equal(c.text, acc + c.delta); acc = c.text; }
    assert.equal(calls[calls.length - 1]?.text, r.text);
    assert.equal(seen[0]?.url, 'https://api.example.test/v1/messages');
    assert.equal(seen[0]?.body.model, 'model-q', 'the tier maps through config');
    assert.equal(seen[0]?.body.stream, true);
    assert.equal(seen[0]?.headers['x-api-key'], 'sk-test-secret');
    assert.ok(!JSON.stringify(seen[0]?.body).includes('sk-test-secret'), 'the key is in one header and nowhere in the body');
  });

  it('never hardcodes a model id: the adapter source names none', async () => {
    const source = await readFile(new URL('../src/adapters/anthropic/sampler.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''), /claude-[a-z0-9.-]+/i);
    assert.throws(() => createAnthropicSampler({ apiKey: 'k', models: { quick: 'q', default: '', complex: 'c' } as never }), /models\.default is required/);
  });

  it('a named model answers only if the host allows it; otherwise the tier runs silently', async () => {
    const a = fakeFetch([sse(turn(text(0, 'x'), 'end_turn'))]);
    const allowed = await sampler(a.fn, { allowedModels: ['model-special'] }).complete([{ role: 'user', content: 'q' }], { modelTier: 'default', model: 'model-special' });
    assert.equal(a.seen[0]?.body.model, 'model-special');
    assert.equal(allowed.modelApplied, 'model-special');
    const b = fakeFetch([sse(turn(text(0, 'x'), 'end_turn'))]);
    const refused = await sampler(b.fn, { allowedModels: ['model-special'] }).complete([{ role: 'user', content: 'q' }], { modelTier: 'complex', model: 'some-other' });
    assert.equal(b.seen[0]?.body.model, 'model-c');
    assert.equal(refused.modelApplied, undefined);
  });

  it('merges consecutive same-role turns, frames the page as the author, and tells the model a json reply is machine-parsed', async () => {
    const { fn, seen } = fakeFetch([sse(turn(text(0, '{}'), 'end_turn'))]);
    await sampler(fn).complete([{ role: 'user', content: 'rules' }, { role: 'user', content: 'ask' }], { modelTier: 'default', json: true });
    assert.deepEqual(seen[0]?.body.messages, [{ role: 'user', content: 'rules\n\nask' }]);
    assert.match(String(seen[0]?.body.system), /written by that page/);
    assert.match(String(seen[0]?.body.system), /machine-parsed/);
  });

  it('images ride with the final user turn', async () => {
    const { fn, seen } = fakeFetch([sse(turn(text(0, 'ok'), 'end_turn'))]);
    await sampler(fn).complete([{ role: 'user', content: 'what is this' }], { modelTier: 'default', images: [{ mediaType: 'image/png', data: 'AAAA' }] });
    const last = (seen[0]?.body.messages as { content: { type: string }[] }[])[0];
    assert.deepEqual(last?.content.map((b) => b.type), ['image', 'text']);
  });

  it('tools: the page runs them between rounds; text of every round joins with a blank line; the last round is forced to answer', async () => {
    const { fn, seen } = fakeFetch([
      sse(turn([...text(0, 'Let me look.'), ...toolUse(1, 'tu_1', 'get_track', '{"na', 'me":"bass"}')], 'tool_use')),
      sse(turn(text(0, 'The bass is at -3 dB.'), 'end_turn')),
    ]);
    const ran: unknown[] = [];
    const r = await sampler(fn).complete([{ role: 'user', content: 'level?' }], {
      modelTier: 'quick',
      tools: [{ name: 'get_track', description: 'Reads a track', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } }],
      runTool: async (call) => { ran.push(call); return { content: '{"volume":-3}', isError: false }; },
    });
    assert.deepEqual(ran, [{ id: 'tu_1', name: 'get_track', input: { name: 'bass' } }]);
    assert.equal(r.text, 'Let me look.\n\nThe bass is at -3 dB.');
    assert.equal(seen.length, 2);
    const second = seen[1]?.body.messages as { role: string; content: { type: string; tool_use_id?: string; is_error?: boolean }[] }[];
    assert.deepEqual(second.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.deepEqual(second[1]?.content.map((b) => b.type), ['text', 'tool_use']);
    assert.deepEqual(second[2]?.content[0], { type: 'tool_result', tool_use_id: 'tu_1', content: '{"volume":-3}', is_error: false });
    assert.deepEqual((seen[0]?.body.tools as { name: string; input_schema: unknown }[])[0]?.name, 'get_track');
  });

  it('a tool that throws is reported to the model as its failure and the call carries on; the round cap forces an answer', async () => {
    const loop = sse(turn(toolUse(0, 'tu_x', 'boom', '{}'), 'tool_use'));
    const { fn, seen } = fakeFetch([loop, loop, sse(turn(text(0, 'gave up'), 'end_turn'))]);
    const r = await sampler(fn, { maxToolRounds: 3 }).complete([{ role: 'user', content: 'go' }], {
      modelTier: 'default',
      tools: [{ name: 'boom', description: 'Always fails' }],
      runTool: async () => { throw new Error('kaboom'); },
    });
    assert.equal(r.text, 'gave up');
    const results = (seen[1]?.body.messages as { content: { content?: string; is_error?: boolean }[] }[]).at(-1)?.content[0];
    assert.deepEqual([results?.content, results?.is_error], ['Error: kaboom', true]);
    assert.equal(seen[0]?.body.tool_choice, undefined);
    assert.deepEqual(seen[2]?.body.tool_choice, { type: 'none' }, 'the last permitted round must answer');
  });

  it('failures map to the contract codes and never carry the key; partial text rides along', async () => {
    const fail = (status: number, body = '{"error":{"message":"nope"}}') => new Response(body, { status });
    const run = (r: Response | ((s: AbortSignal | undefined) => Response)) => sampler(fakeFetch([r]).fn).complete([{ role: 'user', content: 'x' }], { modelTier: 'default' });
    assert.equal(await code(run(fail(401))), 'sampling_disabled');
    assert.equal(await code(run(fail(403))), 'sampling_disabled');
    assert.equal(await code(run(fail(429))), 'rate_limited');
    assert.equal(await code(run(fail(413))), 'prompt_too_large');
    assert.equal(await code(run(fail(400))), 'invalid_request');
    assert.equal(await code(run(fail(500, 'boom'))), 'upstream_error');
    assert.equal(await code(run(fail(529, 'overloaded'))), 'upstream_error');
    const err = await run(fail(401)).catch((e: SampleFailure) => e);
    assert.ok(!String((err as SampleFailure).message).includes('sk-test-secret'));

    assert.equal(await code(run(sse(turn(text(0, 'no'), 'refusal')))), 'refused');
    const refused = await run(sse(turn(text(0, 'partial'), 'refusal'))).catch((e: SampleFailure) => e);
    assert.equal((refused as SampleFailure).text, undefined, 'a refusal withdraws what streamed');
    assert.equal(await code(run(sse(turn([], 'end_turn')))), 'empty_completion');
    assert.equal(await code(run(sse(turn(text(0, '   '), 'end_turn')))), 'empty_completion');
    const midStream = sse([{ type: 'message_start' }, ...text(0, 'half'), { type: 'error', error: { type: 'overloaded_error', message: 'x' } }]);
    const interrupted = await run(midStream).catch((e: SampleFailure) => e);
    assert.deepEqual([(interrupted as SampleFailure).code, (interrupted as SampleFailure).text], ['upstream_error', 'half']);
    const truncated = await run(sse(turn(text(0, 'cut o'), 'max_tokens')));
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.text, 'cut o', 'the text is still everything written');
  });

  it('a stream that closes cleanly before its terminal event is an interrupted answer, not a short success', async () => {
    const run = (r: Response) => sampler(fakeFetch([r]).fn).complete([{ role: 'user', content: 'x' }], { modelTier: 'default' });
    const noStop = sse([{ type: 'message_start', message: {} }, ...text(0, 'half an ans')]);
    const cut = await run(noStop).catch((e: SampleFailure) => e);
    assert.deepEqual([(cut as SampleFailure).code, (cut as SampleFailure).text], ['upstream_error', 'half an ans']);
    const noMessageStop = sse([{ type: 'message_start', message: {} }, ...text(0, 'almost'), { type: 'message_delta', delta: { stop_reason: 'end_turn' } }]);
    assert.equal(await code(run(noMessageStop)), 'upstream_error', 'a stop reason without message_stop is still not terminal');
    const bare = new TextEncoder().encode(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}`);
    const events = turn(text(0, 'whole'), 'end_turn').filter((e) => e.type !== 'message_stop');
    const body = new TextEncoder().encode(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
    const joined = new Uint8Array(body.length + bare.length);
    joined.set(body); joined.set(bare, body.length);
    const unterminated = new Response(new ReadableStream({ start(c) { c.enqueue(joined); c.close(); } }));
    assert.equal((await run(unterminated)).text, 'whole', 'a final frame with no trailing blank line still counts');
  });

  it('abort rejects cancelled with the part that streamed, and a signal already aborted sends nothing', async () => {
    const ctl = new AbortController();
    const stream = (signal: AbortSignal | undefined) => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`));
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'start' } })}\n\n`));
        signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
      },
    }));
    const { fn, seen } = fakeFetch([stream]);
    const p = sampler(fn).complete([{ role: 'user', content: 'x' }], { modelTier: 'default', signal: ctl.signal, onText: () => ctl.abort() });
    const e = await p.catch((x: SampleFailure) => x);
    assert.deepEqual([(e as SampleFailure).code, (e as SampleFailure).text], ['cancelled', 'start']);
    const before = fakeFetch([stream]);
    const pre = new AbortController();
    pre.abort();
    assert.equal(await code(sampler(before.fn).complete([{ role: 'user', content: 'x' }], { modelTier: 'default', signal: pre.signal })), 'cancelled');
    assert.equal(before.seen.length, 0);
    assert.equal(seen.length, 1);
  });

  it('the key can be a function, read at request time, so a rotated key is picked up', async () => {
    let key = 'one';
    const { fn, seen } = fakeFetch([sse(turn(text(0, 'a'), 'end_turn')), sse(turn(text(0, 'b'), 'end_turn'))]);
    const s = sampler(fn, { apiKey: () => key });
    await s.complete([{ role: 'user', content: 'x' }], { modelTier: 'default' });
    key = 'two';
    await s.complete([{ role: 'user', content: 'x' }], { modelTier: 'default' });
    assert.deepEqual(seen.map((x) => x.headers['x-api-key']), ['one', 'two']);
  });
});
