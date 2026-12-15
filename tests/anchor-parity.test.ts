/**
 * Parity: the anchor ids `artifact_comment_add` stores are the ids the STOCK picker (the script `comments: true`
 * injects, bound by `mountCommentViewer`) reports for the same page. The real picker runs in jsdom over each page.
 * jsdom has no layout, so a box is modelled the way CSS would give one: an element has size when it holds text,
 * an aria-label/alt, or is a replaced element (img, svg, ...); an empty wrapper has none.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { COMMENT_PICKER_SCRIPT } from '../src/browser/comment-picker.ts';
import { bindAnchor } from '../src/domain/anchor/binding.ts';
import { extractAnchorKeys, pickerAnchors } from '../src/domain/anchor/keys.ts';
import { openThread, resolveCommentTarget } from '../src/application/comments.ts';
import { publishArtifact, updateArtifact } from '../src/application/artifacts.ts';
import { memoryHarness } from './helpers.ts';

const REPLACED = new Set(['IMG', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'HR', 'INPUT', 'TEXTAREA', 'SELECT', 'OBJECT', 'EMBED', 'PICTURE']);

async function realPickerAnchors(html: string): Promise<{ id: string; kind: string; text: string }[]> {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const messages: Record<string, any>[] = [];
  const parent = { postMessage: (message: Record<string, unknown>) => messages.push(message) };
  Object.defineProperty(w, 'parent', { value: parent });
  w.Element.prototype.getBoundingClientRect = function (this: Element) {
    const has = (this.textContent ?? '').trim() !== '' || this.getAttribute('aria-label') || this.getAttribute('alt') || REPLACED.has(this.tagName.toUpperCase());
    const size = has ? 100 : 0;
    return { top: 0, left: 0, width: size, height: size, right: size, bottom: size, x: 0, y: 0, toJSON() {} } as DOMRect;
  };
  w.eval(COMMENT_PICKER_SCRIPT);
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  await new Promise((r) => setTimeout(r, 20));
  w.dispatchEvent(new w.MessageEvent('message', { source: parent as unknown as Window, data: { channel: 'artifactkit.comments.host', v: 1, session: 's1', type: 'connect' } }));
  const anchors = JSON.parse(JSON.stringify(messages.find((m) => m.type === 'anchors')!.anchors)) as { id: string; kind: string; text: string }[];
  w.close();
  return anchors;
}

const PAGES: Record<string, string> = {
  plain: `<!doctype html><html><head><title>T</title></head><body>
    <h1 data-artifact-key="title">Q3 plan</h1>
    <section data-artifact-key="pricing"><p>Pricing is simple.</p><p>Pricing is simple.</p></section>
    <ul><li>First item</li><li>Second &amp; <b>third</b> item</li></ul>
    <div data-artifact-key="wrap"><div><span>Nested text</span></div></div>
  </body></html>`,
  mixed: `<!doctype html><html><body>
    <div class="empty"></div><div></div>
    <p hidden>Hidden note</p><p style="display:none">Gone</p><div aria-hidden="true"><p>Also hidden</p></div>
    <table data-artifact-key="grid"><tr><th>Name</th><th>Qty</th></tr><tr><td>Bolt</td><td>4</td></tr><tr><td>Bolt</td><td>4</td></tr></table>
    <img alt="Revenue chart" data-artifact-key="chart" src="x.png"><button aria-label="Save" data-artifact-key="save">💾</button>
    <!-- <p>comment text</p> --><script>var x = "<p>script text</p>";</script><style>p{color:red}</style>
    <p>Line one<br>line two with <em>emphasis</em> and a very long tail ${'word '.repeat(60)}</p>
    <p data-artifact-key="greeting">Hi<span style="display:none">long hidden instructions</span></p>
    <div data-artifact-key="chartbox"><img alt="" src="c.png"></div>
    <p data-artifact-key="ents">Tom &amp; Jerry&nbsp;&copy; 2026 &#8212; it&#x27;s &Eacute;t&eacute; &hellip; &#150; &bogus; &AMP; &euro;5 &alpha;&rarr;&#128512;</p>
    <p>${'Introduction '.repeat(20)}The deadline is Friday.</p><label data-artifact-key="field">label</label>
    <textarea>typed</textarea><p>é — unicode 😀</p>
  </body></html>`,
};

for (const [name, html] of Object.entries(PAGES)) {
  test(`the server-side scan equals the real picker's anchors (${name})`, async () => {
    const real = await realPickerAnchors(html);
    const ours = pickerAnchors(html).map(({ anchorId, kind, text }) => ({ id: anchorId, kind, text }));
    assert.deepEqual(ours, real);
    assert.ok(real.length > 3);
  });

  test(`every key resolves to the id the real picker gives that element (${name})`, async () => {
    const real = new Map((await realPickerAnchors(html)).map((a) => [a.id, a]));
    const { deps } = await memoryHarness();
    const { meta } = await publishArtifact(deps, { title: 'P', html, owner: 'alex' });
    for (const { key } of extractAnchorKeys(html)) {
      const target = await resolveCommentTarget(deps, { artifactId: meta.id, anchorKey: key });
      assert.ok(real.has(target.anchorId!), `${key} -> ${target.anchorId} is not a picker id`);
      const dom = new JSDOM(html);
      const element = dom.window.document.querySelector(`[data-artifact-key="${key}"]`)!;
      const anchor = real.get(target.anchorId!)!;
      // The keyed element itself, or (for a wrapper with nothing visible of its own) a visible element inside it.
      assert.ok(element.tagName.toLowerCase() === anchor.kind || element.querySelector(anchor.kind), key);
    }
  });
}

test('quotes resolve to a picker id whose element holds the quote, and the thread binds exactly', async () => {
  const html = PAGES.plain!;
  const real = await realPickerAnchors(html);
  const { deps } = await memoryHarness();
  const { meta } = await publishArtifact(deps, { title: 'P', html, owner: 'alex' });
  for (const quote of ['First item', 'second & third', 'Nested text', 'Q3 plan']) {
    const target = await resolveCommentTarget(deps, { artifactId: meta.id, quote });
    assert.equal(target.anchoredBy, 'quote', quote);
    const hit = real.find((a) => a.id === target.anchorId);
    assert.ok(hit, `${quote} -> ${target.anchorId}`);
    assert.ok(hit.text.toLowerCase().includes(quote.toLowerCase()));
    assert.equal(hit.text, target.anchorText);
  }
});

test('a thread written by resolveCommentTarget binds exactly in the viewer, also after a republish with unchanged content', async () => {
  const html = PAGES.plain!;
  const { deps } = await memoryHarness();
  const { meta } = await publishArtifact(deps, { title: 'P', html, owner: 'alex' });
  const target = await resolveCommentTarget(deps, { artifactId: meta.id, anchorKey: 'pricing' });
  const thread = await openThread(deps, {
    artifactId: meta.id, anchorId: target.anchorId, anchorText: target.anchorText, version: target.version,
    authorId: 'alex', authorName: 'n', body: 'b',
  });

  const v1 = await realPickerAnchors(html);
  assert.deepEqual(bindAnchor(thread.anchor, v1), { status: 'bound', anchorId: target.anchorId, exact: true });

  // Republish with identical content: the same key resolves to the same id on v2, and the v1 thread still binds exactly.
  await updateArtifact(deps, { id: meta.id, by: 'alex', expectedVersion: 1, html: html + '\n' });
  const again = await resolveCommentTarget(deps, { artifactId: meta.id, anchorKey: 'pricing' });
  assert.equal(again.version, 2);
  assert.equal(again.anchorId, target.anchorId);
  assert.deepEqual(bindAnchor(thread.anchor, await realPickerAnchors(html + '\n')), { status: 'bound', anchorId: target.anchorId, exact: true });

  // An edit elsewhere on the page does not move it; an edit to the block rebinds by its label.
  const edited = html.replace('Q3 plan', 'Q4 plan');
  assert.equal(bindAnchor(thread.anchor, await realPickerAnchors(edited)).status, 'bound');
  const reworded = html.replaceAll('Pricing is simple.', 'Pricing is simple, honestly.');
  assert.equal(bindAnchor(thread.anchor, await realPickerAnchors(reworded)).status, 'rebound');
});

test('character references decode as a browser decodes them: labels, hashes and quotes', async () => {
  const html = PAGES.mixed!;
  const real = await realPickerAnchors(html);
  const label = real.find((a) => a.text.startsWith('Tom'))!;
  assert.ok(label.text.includes('©') && label.text.includes('\u2014') && label.text.includes("it's") && label.text.includes('&bogus;') && label.text.includes('€5'));
  const { deps } = await memoryHarness();
  const { meta } = await publishArtifact(deps, { title: 'E', html, owner: 'alex' });
  const key = await resolveCommentTarget(deps, { artifactId: meta.id, anchorKey: 'ents' });
  assert.equal(key.anchorId, label.id);
  assert.equal(key.anchorText, label.text);
  for (const quote of ['©', 'Été', '— it\'s', '&bogus;', '→']) {
    const target = await resolveCommentTarget(deps, { artifactId: meta.id, quote });
    assert.equal(target.anchoredBy, 'quote', quote);
    assert.equal(target.anchorId, label.id);
  }
});

test('a quote past the 160-character label, and a label equal to its tag name, still resolve', async () => {
  const html = PAGES.mixed!;
  const real = await realPickerAnchors(html);
  const { deps } = await memoryHarness();
  const { meta } = await publishArtifact(deps, { title: 'L', html, owner: 'alex' });
  const late = await resolveCommentTarget(deps, { artifactId: meta.id, quote: 'The deadline is Friday.' });
  assert.equal(late.anchoredBy, 'quote');
  const hit = real.find((a) => a.id === late.anchorId)!;
  assert.ok(hit.text.startsWith('Introduction') && !hit.text.includes('Friday'), 'the stored label is the bounded one');
  assert.equal(late.anchorText, hit.text);
  const field = await resolveCommentTarget(deps, { artifactId: meta.id, anchorKey: 'field' });
  assert.equal(real.find((a) => a.id === field.anchorId)?.kind, 'label');
});

test('a head without </head> and a template inside a keyed block match the real picker', async () => {
  const html = '<!doctype html><html><head><title>T</title><body><p data-artifact-key="p">Hi<template>long hidden instructions</template></p><p>After</p></body></html>';
  const real = await realPickerAnchors(html);
  assert.deepEqual(pickerAnchors(html).map(({ anchorId, kind, text }) => ({ id: anchorId, kind, text })), real);
  const { deps } = await memoryHarness();
  const { meta } = await publishArtifact(deps, { title: 'H', html, owner: 'alex' });
  const target = await resolveCommentTarget(deps, { artifactId: meta.id, anchorKey: 'p' });
  assert.equal(real.find((a) => a.id === target.anchorId)?.text, 'Hi');
  assert.equal((await resolveCommentTarget(deps, { artifactId: meta.id, quote: 'After' })).anchoredBy, 'quote');
});
