/**
 * `dictation` end to end: the page asks, the chrome provider owns the recognizer and the consent
 * dialog, and words come back as events. The recognizer is a fake; the Web Speech wrapper is exercised
 * against a fake `SpeechRecognition`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDictationProvider, webSpeechRecognizer, type DictationProvider, type Recognizer, type RecognizerHandlers } from '../src/browser/providers/index.ts';
import { validateCapabilities } from '../src/domain/capability/registry.ts';
import { openAs } from './runtime-harness.ts';
import { makeArtifact, until } from './tier3-harness.ts';

class FakeRecognizer implements Recognizer {
  handlers!: RecognizerHandlers;
  options: { language?: string } = {};
  started = 0;
  holdStart = false;
  start(options: { language?: string }, handlers: RecognizerHandlers) {
    this.started++;
    this.options = options;
    this.handlers = handlers;
    if (!this.holdStart) queueMicrotask(() => handlers.listening());
  }
  stop() { this.handlers.final(' last words'); queueMicrotask(() => this.handlers.ended('stopped')); }
  abort() { this.handlers.ended('viewer_stopped'); }
}

async function openWith(options: Partial<Parameters<typeof createDictationProvider>[0]> & { token?: string } = {}) {
  const rec = new FakeRecognizer();
  const asked: number[] = [];
  const clock = { hidden: false, listeners: new Set<() => void>() };
  const provider: DictationProvider = createDictationProvider({
    recognizer: () => rec,
    consent: async () => (asked.push(1), true),
    visibility: { hidden: () => clock.hidden, onChange: (fn) => (clock.listeners.add(fn), () => clock.listeners.delete(fn)) },
    ...options,
  });
  const { env, id } = await makeArtifact({}, { dictation: {} });
  const page = await openAs(env, id, { token: options.token ?? 'tok_contrib', providers: { dictation: provider } });
  const dictation = await page.claude.use('dictation');
  return { rec, asked, clock, provider, page, dictation, env, id };
}

const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);

describe('dictation availability', () => {
  it('is declared as {} and nothing else', () => {
    assert.deepEqual(validateCapabilities({ dictation: {} }), { dictation: {} });
    assert.throws(() => validateCapabilities({ dictation: { language: 'en' } }), /takes no options/);
  });

  it('resolves null where the chrome has no recognizer, for guests, for anonymous visitors and when undeclared', async () => {
    const noRec = await openWith({ recognizer: () => null });
    assert.equal(noRec.dictation, null, 'no recognizer: hide the control');
    noRec.page.close();

    const guest = await openWith({ token: 'tok_guest' });
    assert.equal(guest.dictation, null, 'viewers outside the organization are never offered it');
    guest.page.close();

    const view = await openWith({ token: 'tok_view' });
    assert.equal(typeof view.dictation?.start, 'function', 'a member at view level is offered it');
    view.page.close();

    const m = await openWith();
    const { shareArtifact } = await import('../src/application/artifacts.ts');
    const { token } = await shareArtifact(m.env.deps, { id: m.id, by: 'u_sean' });
    const visitor = await openAs(m.env, m.id, { shareToken: token });
    assert.equal(await visitor.claude.use('dictation'), null, 'an anonymous link visitor');
    const none = await makeArtifact({}, { user: {} });
    const p = await openAs(none.env, none.id, { token: 'tok_admin', providers: { dictation: createDictationProvider({ recognizer: () => new FakeRecognizer(), consent: async () => true }) } });
    assert.equal(await p.claude.use('dictation'), null, 'undeclared');
    for (const x of [m.page, visitor, p]) x.close();
  });
});

describe('dictation sessions', () => {
  it('start asks once, listens, hands over partial and final text in order with the joining space, and stop waits for the last words', async () => {
    const { rec, asked, dictation, page } = await openWith();
    const log: string[] = [];
    dictation.onState((e: { state: string; reason?: string }) => log.push(`state:${e.state}${e.reason ? `/${e.reason}` : ''}`));
    dictation.onPartial((e: { text: string }) => log.push(`partial:${e.text}`));
    dictation.onFinal((e: { text: string }) => log.push(`final:${e.text}`));
    assert.equal(dictation.active(), false);
    await dictation.start({ language: 'en-GB' });
    assert.equal(dictation.active(), true);
    assert.equal(rec.options.language, 'en-GB');
    rec.handlers.partial('hello wor');
    rec.handlers.final('hello world');
    rec.handlers.partial('and');
    rec.handlers.final('and more');
    await until(() => log.includes('final:' + ' and more'), 'the second final');
    await dictation.stop();
    assert.equal(dictation.active(), false);
    assert.deepEqual(log.filter((x) => x !== 'partial:'), [
      'state:starting', 'state:listening', 'partial:hello wor', 'final:hello world', 'partial:and', 'final: and more',
      'state:finishing', 'final: last words', 'state:idle/stopped',
    ], 'a settled phrase clears the partial; the last words arrive before idle');
    assert.deepEqual(asked, [1]);
    await dictation.start();
    assert.equal(asked.length, 1, 'consent is asked once per view');
    await dictation.stop();
    page.close();
  });

  it('a final starts with a space only when one is needed to join it to the last piece, even across sessions', async () => {
    const { rec, dictation, page } = await openWith();
    const finals: string[] = [];
    dictation.onFinal((e: { text: string }) => finals.push(e.text));
    await dictation.start();
    rec.handlers.final('first');
    rec.handlers.final('second');
    rec.handlers.final(' third');
    rec.handlers.final('fourth ');
    rec.handlers.final('fifth');
    rec.handlers.final('   ');
    await until(() => finals.length === 5, 'five finals');
    assert.deepEqual(finals, ['first', ' second', ' third', ' fourth ', 'fifth'], 'a blank piece is not delivered; a piece after one ending in a space needs none');
    await dictation.stop();
    await dictation.start();
    rec.handlers.final('new session');
    await until(() => finals.length === 7, 'the next session');
    assert.equal(finals[6], ' new session', 'joined to the last piece of the earlier session');
    page.close();
  });

  it('start while listening resolves at once; stop while idle resolves at once; a late onState hears a non-idle state', async () => {
    const { rec, dictation, page } = await openWith();
    await dictation.stop();
    await dictation.start();
    await dictation.start();
    assert.equal(rec.started, 1);
    const late: string[] = [];
    dictation.onState((e: { state: string }) => late.push(e.state));
    await until(() => late.length, 'the replay');
    assert.deepEqual(late, ['listening']);
    await dictation.stop();
    page.close();
  });

  it('a no from the viewer is not_granted and a closed question is dismissed; the page returns to idle with that reason', async () => {
    for (const [answer, code] of [[false, 'not_granted'], ['dismissed', 'dismissed']] as const) {
      const { dictation, page } = await openWith({ consent: async () => answer });
      const reasons: (string | undefined)[] = [];
      dictation.onState((e: { state: string; reason?: string }) => e.state === 'idle' && reasons.push(e.reason));
      assert.equal(await codeOf(dictation.start()), code);
      await until(() => reasons.length, 'idle');
      assert.deepEqual(reasons, [code]);
      assert.equal(dictation.active(), false);
      page.close();
    }
  });

  it('the chrome\'s own Stop ends it as viewer_stopped; hiding the view ends it as hidden; one session lasts at most its limit', async () => {
    const a = await openWith();
    const ra: (string | undefined)[] = [];
    a.dictation.onState((e: { state: string; reason?: string }) => e.state === 'idle' && ra.push(e.reason));
    await a.dictation.start();
    a.provider.viewerStop();
    await until(() => ra.length, 'idle');
    assert.equal(ra[0], 'viewer_stopped');
    a.page.close();

    const b = await openWith();
    const rb: (string | undefined)[] = [];
    b.dictation.onState((e: { state: string; reason?: string }) => e.state === 'idle' && rb.push(e.reason));
    await b.dictation.start();
    b.clock.hidden = true;
    for (const l of b.clock.listeners) l();
    await until(() => rb.length, 'idle');
    assert.equal(rb[0], 'hidden');
    b.page.close();

    const c = await openWith({ timeLimitMs: 30 });
    const rc: (string | undefined)[] = [];
    c.dictation.onState((e: { state: string; reason?: string }) => e.state === 'idle' && rc.push(e.reason));
    await c.dictation.start();
    await until(() => rc.length, 'the limit');
    assert.equal(rc[0], 'time_limit');
    c.page.close();
  });

  it('the microphone or speech service failing ends it as upstream_error; a recognizer that cannot start rejects start', async () => {
    const a = await openWith();
    const ra: (string | undefined)[] = [];
    a.dictation.onState((e: { state: string; reason?: string }) => e.state === 'idle' && ra.push(e.reason));
    await a.dictation.start();
    a.rec.handlers.ended('upstream_error');
    await until(() => ra.length, 'idle');
    assert.equal(ra[0], 'upstream_error');
    a.page.close();

    const rec = new FakeRecognizer();
    rec.holdStart = true;
    const b = await openWith({ recognizer: () => rec });
    const p = codeOf(b.dictation.start());
    await until(() => rec.started, 'the recognizer to be asked');
    rec.handlers.ended('not_granted');
    assert.equal(await p, 'not_granted');
    b.page.close();
  });

  it('a stop before it is listening rejects start with stopped', async () => {
    const rec = new FakeRecognizer();
    rec.holdStart = true;
    const { dictation, page } = await openWith({ recognizer: () => rec });
    const p = codeOf(dictation.start());
    await until(() => rec.started, 'starting');
    await dictation.stop();
    assert.equal(await p, 'stopped');
    assert.equal(dictation.active(), false);
    page.close();
  });

  it('bad arguments are invalid_argument; a call outside a gesture is no_gesture where the browser can say so', async () => {
    const { dictation, page } = await openWith();
    assert.equal(await codeOf(dictation.start({ language: 'not a tag!' })), 'invalid_argument');
    assert.equal(await codeOf(dictation.start('en')), 'invalid_argument');
    assert.throws(() => dictation.onFinal('nope'), TypeError);
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: { userActivation: { isActive: false } }, configurable: true });
    try {
      assert.equal(await codeOf(dictation.start()), 'no_gesture');
    } finally {
      if (original) Object.defineProperty(globalThis, 'navigator', original);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
    page.close();
  });
});

describe('the Web Speech recognizer', () => {
  it('is null where the API is absent', () => {
    assert.equal(webSpeechRecognizer({})(), null);
  });

  it('maps interim results to partials, final results to finals, and errors to end reasons', () => {
    let instance!: { onstart: () => void; onresult: (e: unknown) => void; onerror: (e: { error?: string }) => void; onend: () => void; lang: string; continuous: boolean; interimResults: boolean; stopped: boolean };
    class FakeSpeech {
      lang = ''; continuous = false; interimResults = false; stopped = false;
      onstart: () => void = () => {}; onend: () => void = () => {}; onerror: (e: { error?: string }) => void = () => {}; onresult: (e: unknown) => void = () => {};
      constructor() { instance = this as never; }
      start() { this.onstart(); }
      stop() { this.stopped = true; this.onend(); }
      abort() { this.stopped = true; this.onerror({ error: 'aborted' }); }
    }
    const make = webSpeechRecognizer({ webkitSpeechRecognition: FakeSpeech });
    const r = make() as Recognizer;
    const log: string[] = [];
    r.start({ language: 'fr-FR' }, { listening: () => log.push('listening'), partial: (t) => log.push(`p:${t}`), final: (t) => log.push(`f:${t}`), ended: (why) => log.push(`end:${why}`) });
    assert.deepEqual([instance.lang, instance.continuous, instance.interimResults], ['fr-FR', true, true]);
    const result = (text: string, isFinal: boolean) => Object.assign([{ transcript: text }], { isFinal });
    instance.onresult({ resultIndex: 0, results: [result('bon', false), result('jour', false)] });
    instance.onresult({ resultIndex: 0, results: [result('bonjour', true)] });
    r.stop();
    assert.deepEqual(log, ['listening', 'p:bonjour', 'f:bonjour', 'p:', 'end:stopped']);

    const r2 = make() as Recognizer;
    const log2: string[] = [];
    r2.start({}, { listening: () => {}, partial: () => {}, final: () => {}, ended: (why) => log2.push(why) });
    instance.onerror({ error: 'not-allowed' });
    assert.deepEqual(log2, ['not_granted']);
    const r3 = make() as Recognizer;
    const log3: string[] = [];
    r3.start({}, { listening: () => {}, partial: () => {}, final: () => {}, ended: (why) => log3.push(why) });
    instance.onerror({ error: 'network' });
    assert.deepEqual(log3, ['upstream_error']);
  });
});
