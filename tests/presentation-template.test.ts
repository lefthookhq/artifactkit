import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { parseCue, sampleDeck, sampleNotes, validateDeck } from '../examples/presentation/deck.ts';
import { renderAudience, renderPresenterData } from '../examples/presentation/render.ts';

test('audience projection excludes presenter data even when present on authoring objects', () => {
  const sentinel = 'PRIVATE-NOTES-SENTINEL';
  const input = { ...sampleDeck, notes: sentinel, slides: sampleDeck.slides.map(slide => ({ ...slide, notes: sentinel })) };
  const html = renderAudience(input);
  assert.doesNotMatch(html, /PRIVATE-NOTES-SENTINEL|presenter-notes\.json|BroadcastChannel|gsap|password/i);
  const privateData = JSON.parse(renderPresenterData(sampleDeck, sampleNotes));
  assert.equal(privateData.slides[0].id, sampleDeck.slides[0]!.id);
  assert.equal(privateData.slides[0].targetSeconds, 60);
  assert.ok(privateData.slides[0].notes.length);
  assert.ok(html.includes('id="the-idea"'));
  assert.equal(parseCue('[2] Explain the second reveal.').step, 2);
});

test('authoring guard rejects duplicate slide IDs and unmatched notes or reveal cues', () => {
  assert.throws(() => validateDeck({ ...sampleDeck, slides: [sampleDeck.slides[0]!, sampleDeck.slides[0]!] }), /unique/);
  assert.throws(() => validateDeck(sampleDeck, { unknown: { notes: [] } }), /unknown/);
  assert.throws(() => validateDeck(sampleDeck, { 'the-idea': { notes: [{ step: 4, text: 'Too far' }] } }), /Invalid speaker cue/);
});

test('audience copy is escaped and the no-script document contains every slide', () => {
  const malicious = '</script><script>window.leak=true</script>';
  const html = renderAudience({ ...sampleDeck, title: malicious, slides: [{ ...sampleDeck.slides[0]!, title: malicious, points: [malicious] }] });
  assert.ok(!html.includes(malicious));
  const dom = new JSDOM(renderAudience(sampleDeck));
  assert.equal(dom.window.document.querySelectorAll('[data-slide]:not([hidden])').length, 3);
  assert.equal(dom.window.document.querySelectorAll('[data-step][aria-hidden]').length, 0);
  dom.window.close();
});

test('player reveals and reverses steps, respects controls, and supports reading mode', () => {
  const dom = new JSDOM(renderAudience(sampleDeck), { url: 'https://example.test', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, doc = w.document;
  const scrolled: string[] = [], errors: unknown[] = [];
  w.HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.id); };
  w.addEventListener('error', event => errors.push(event.error));
  w.eval(readFileSync(new URL('../examples/presentation/audience.js', import.meta.url), 'utf8'));
  const key = (value: string, target: Element = doc.body) => target.dispatchEvent(new w.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }));
  const click = (id: string) => (doc.querySelector(id) as HTMLButtonElement).click();
  assert.equal(doc.querySelectorAll('[data-slide]:not([hidden])').length, 1);
  assert.equal(doc.querySelectorAll('#the-idea .unrevealed').length, 3);
  key('ArrowRight', doc.querySelector('#reading')!);
  assert.equal(doc.querySelectorAll('#the-idea .unrevealed').length, 3);
  click('#next'); click('#next'); click('#next'); click('#next');
  assert.equal(doc.querySelector('[data-slide]:not([hidden])')!.id, 'the-handoff');
  assert.ok(scrolled.includes('title-the-handoff'));
  click('#back');
  assert.equal(doc.querySelector('[data-slide]:not([hidden])')!.id, 'the-idea');
  assert.equal(doc.querySelectorAll('#the-idea .unrevealed').length, 0);
  click('#back'); assert.equal(doc.querySelectorAll('#the-idea .unrevealed').length, 1);
  click('#reading'); assert.equal(doc.querySelectorAll('[data-slide]:not([hidden])').length, 3);
  assert.equal(doc.querySelectorAll('[data-step][aria-hidden]').length, 0);
  click('a[data-go="1"]'); click('#reading');
  assert.equal(doc.querySelector('[data-slide]:not([hidden])')!.id, 'the-handoff');
  key('End'); assert.equal(doc.querySelector('[data-slide]:not([hidden])')!.id, 'the-conversation');
  click('#next'); click('#next'); assert.equal(doc.querySelector('#next')!.textContent, 'End of deck');
  assert.equal((doc.querySelector('#next') as HTMLButtonElement).disabled, true);
  key('Escape'); assert.equal(doc.querySelectorAll('[data-slide]:not([hidden])').length, 3);
  assert.deepEqual(errors, []);
  dom.window.close();
});
