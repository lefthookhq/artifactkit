import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { COMMENT_PICKER_SCRIPT } from '../src/browser/comment-picker.ts';
import { MAX_ANCHORS, isPickerMessage, isTrackList } from '../src/browser/comment-protocol.ts';
import { createCommentHost } from '../src/browser/comment-host.ts';
import { mountCommentViewer, type CommentViewerOptions, type CommentViewerState } from '../src/browser/comment-viewer.ts';
import { COMMENT_VIEWER_CSS } from '../src/browser/comment-styles.ts';
import type { CommentClient } from '../src/browser/comment-client.ts';
import type { AnchorRect } from '../src/browser/comment-protocol.ts';
import type { ThreadView } from '../src/application/comments.ts';
import type { ThreadId } from '../src/domain/comment/thread.ts';

const wait = (ms = 60) => new Promise(resolve => setTimeout(resolve, ms));
const wire = (type: string, extra = {}) => ({ channel: 'artifactkit.comments', v: 1, session: 'test-session', type, ...extra });
const rect = (x: number, y: number, width = 100, height = 20): AnchorRect => ({ x, y, width, height });

// ── protocol ──────────────────────────────────────────────────────────────────

test('anchor-rects messages are bounded: ids, count, number range and shape', () => {
  const ok = { 'p:abc:1': rect(1, 2, 3, 4) };
  assert.equal(isPickerMessage(wire('anchor-rects', { rects: ok })), true);
  assert.equal(isPickerMessage(wire('anchor-rects', { rects: {} })), true);
  const many = Object.fromEntries(Array.from({ length: MAX_ANCHORS + 1 }, (_, i) => [`p:h${i}:1`, rect(0, 0)]));
  const full = Object.fromEntries(Array.from({ length: MAX_ANCHORS }, (_, i) => [`p:h${i}:1`, rect(0, 0)]));
  assert.equal(isPickerMessage(wire('anchor-rects', { rects: full })), true);
  for (const rects of [
    many, [], null, 'x',
    { 'no-colon': rect(0, 0) }, { ['p:' + 'x'.repeat(200)]: rect(0, 0) }, { 'P:abc:1': rect(0, 0) },
    { 'p:a:1': rect(Infinity, 0) }, { 'p:a:1': rect(NaN, 0) }, { 'p:a:1': rect(100000, 0) }, { 'p:a:1': rect(0, -100000) },
    { 'p:a:1': rect(0, 0, -1, 1) }, { 'p:a:1': rect(0, 0, 1, -1) }, { 'p:a:1': { x: 0, y: 0, width: 1 } }, { 'p:a:1': { x: '0', y: 0, width: 1, height: 1 } },
  ]) assert.equal(isPickerMessage(wire('anchor-rects', { rects })), false, JSON.stringify(rects)?.slice(0, 60));
  assert.equal(isPickerMessage(wire('anchor-rects', { rects: ok, session: '' })), false);
  assert.equal(isPickerMessage({ ...wire('anchor-rects', { rects: ok }), v: 2 }), false);
  // An own "__proto__" key (structured clone can produce one) is not an anchor id.
  assert.equal(isPickerMessage(wire('anchor-rects', { rects: JSON.parse('{"__proto__":{"x":1,"y":1,"width":1,"height":1}}') })), false);
});

test('track lists are bounded arrays of anchor ids', () => {
  assert.equal(isTrackList([]), true);
  assert.equal(isTrackList(['p:a:1']), true);
  assert.equal(isTrackList(Array(MAX_ANCHORS + 1).fill('p:a:1')), false);
  for (const bad of ['p:a:1', [1], ['nocolon'], ['p:' + 'x'.repeat(200)], [{}], null]) assert.equal(isTrackList(bad), false);
});

// ── host ──────────────────────────────────────────────────────────────────────

test('host sends track once per change, resends it after a reset, and forwards rects only for tracked ids', () => {
  const sent: Record<string, unknown>[] = [], got: ReadonlyMap<string, AnchorRect>[] = [];
  const frame = { postMessage: (message: Record<string, unknown>) => sent.push(message) } as unknown as Window;
  const host = createCommentHost({ frame: () => frame, onRects: rects => got.push(rects) });
  host.connect(); assert.deepEqual(sent.map(m => m.type), ['connect'], 'nothing tracked, nothing extra sent');
  const session = sent[0]!.session;
  const inbound = (source: unknown, nonce: unknown, rects: unknown) => ({ source, data: { ...wire('anchor-rects', { rects }), session: nonce } } as MessageEvent);
  host.onMessage(inbound(frame, session, { 'p:a:1': rect(1, 1) })); assert.equal(got.length, 0, 'no tracking, no rects');
  host.track(['p:a:1', 'p:a:1', 'p:b:1']); host.track(['p:a:1', 'p:b:1']);
  assert.deepEqual(sent.filter(m => m.type === 'track').map(m => m.ids), [['p:a:1', 'p:b:1']], 'deduplicated and not repeated');
  host.onMessage(inbound({}, session, { 'p:a:1': rect(1, 1) })); host.onMessage(inbound(frame, 'old', { 'p:a:1': rect(1, 1) })); assert.equal(got.length, 0);
  host.onMessage(inbound(frame, session, { 'p:a:1': rect(1, 1), 'p:other:1': rect(2, 2) }));
  assert.deepEqual([...got[0]!.keys()], ['p:a:1'], 'ids the host did not ask about are dropped');
  host.reset(); assert.equal(got.at(-1)!.size, 0, 'a new document clears rects');
  assert.deepEqual(sent.slice(-2).map(m => m.type), ['connect', 'track'], 'tracking is re-sent to the new document');
  const next = sent.at(-1)!.session; assert.notEqual(next, session);
  host.onMessage(inbound(frame, session, { 'p:a:1': rect(1, 1) })); assert.equal(got.length, 2, 'stale session ignored');
  host.highlight('p:a:1'); host.highlight(null); host.highlight(null);
  assert.deepEqual(sent.filter(m => m.type === 'highlight').map(m => m.id), ['p:a:1', null]);
  host.track([]); assert.equal(sent.at(-1)!.type, 'track'); assert.deepEqual(sent.at(-1)!.ids, []);
  const before = sent.length; host.destroy(); assert.deepEqual(sent.slice(before).map(m => m.type), ['mode'], 'nothing tracked: teardown adds nothing');
});

test('host teardown stops tracking and clears the highlight', () => {
  const sent: Record<string, unknown>[] = [];
  const frame = { postMessage: (message: Record<string, unknown>) => sent.push(message) } as unknown as Window;
  const host = createCommentHost({ frame: () => frame }); host.connect();
  host.track(['p:a:1']); host.highlight('p:a:1'); host.destroy();
  assert.deepEqual(sent.slice(-3).map(m => m.type), ['mode', 'track', 'highlight']);
  assert.deepEqual(sent.at(-2)!.ids, []); assert.equal(sent.at(-1)!.id, null);
});

// ── picker (the real script, in jsdom) ────────────────────────────────────────

async function picker(html = '<!doctype html><html><body><h2>Launch plan</h2><p>Body copy</p><p>Footer note</p></body></html>', beforeStart: (w: JSDOM['window']) => void = () => {}) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, messages: Record<string, unknown>[] = [];
  beforeStart(w);
  const parent = { postMessage: (message: Record<string, unknown>) => messages.push(message) };
  Object.defineProperty(w, 'parent', { value: parent });
  const boxes = new Map<Element, { top: number; left: number; width: number; height: number }>();
  const box = (el: Element) => boxes.get(el) ?? { top: 10, left: 10, width: 100, height: 30 };
  w.Element.prototype.getBoundingClientRect = function (this: Element) { const b = box(this); return { ...b, right: b.left + b.width, bottom: b.top + b.height, x: b.left, y: b.top, toJSON() {} }; };
  w.eval(COMMENT_PICKER_SCRIPT); w.document.dispatchEvent(new w.Event('DOMContentLoaded')); await wait();
  const command = (type: string, extra = {}, source: unknown = parent) => w.dispatchEvent(new w.MessageEvent('message', { source: source as Window, data: { channel: 'artifactkit.comments.host', v: 1, session: 'test-session', type, ...extra } }));
  command('connect');
  const idOf = (el: Element) => { const inventory = messages.filter(m => m.type === 'anchors').at(-1)!.anchors as { id: string; kind: string; text: string }[]; return inventory.find(a => a.text === el.textContent!.trim() && a.kind === el.tagName.toLowerCase())!.id; };
  const rects = () => messages.filter(m => m.type === 'anchor-rects') as { rects: Record<string, AnchorRect> }[];
  return { dom, w, messages, parent, boxes, command, idOf, rects };
}

test('picker sends no rectangles unless the host tracks anchors', async () => {
  const p = await picker();
  p.w.dispatchEvent(new p.w.Event('scroll')); p.w.dispatchEvent(new p.w.Event('resize')); await wait();
  assert.equal(p.rects().length, 0); p.dom.window.close();
});

test('tracked rectangles: only requested ids, rounded, clamped, re-measured on scroll, resize and mutation, and not repeated when unchanged', async () => {
  const p = await picker();
  const h2 = p.w.document.querySelector('h2')!, [body, footer] = Array.from(p.w.document.querySelectorAll('p'));
  p.boxes.set(h2, { top: 10.4, left: 20.6, width: 300.2, height: 40 }); p.boxes.set(body!, { top: 70, left: 20, width: 300, height: 60 });
  p.boxes.set(footer!, { top: 1e9, left: -1e9, width: 1e9, height: 5 });
  p.command('track', { ids: [p.idOf(h2), p.idOf(footer!), 'p:missing:1'] });
  assert.equal(p.rects().length, 1, 'answers a track command immediately');
  const first = p.rects()[0]!.rects;
  assert.deepEqual(Object.keys(first).sort(), [p.idOf(h2), p.idOf(footer!)].sort(), 'untracked blocks and unknown ids are not reported');
  assert.deepEqual(JSON.parse(JSON.stringify(first[p.idOf(h2)])), { x: 21, y: 10, width: 300, height: 40 });
  assert.deepEqual(JSON.parse(JSON.stringify(first[p.idOf(footer!)])), { x: -99999, y: 99999, width: 99999, height: 5 }, 'clamped to the range the host accepts');
  for (const message of p.messages.filter(m => m.type === 'anchor-rects')) assert.equal(isPickerMessage(message), true);

  p.w.dispatchEvent(new p.w.Event('scroll')); await wait(); assert.equal(p.rects().length, 1, 'nothing moved, nothing sent');
  p.boxes.set(h2, { top: -90, left: 20, width: 300, height: 40 }); p.w.dispatchEvent(new p.w.Event('scroll')); p.w.dispatchEvent(new p.w.Event('scroll')); await wait();
  assert.equal(p.rects().length, 2, 'a burst of scroll events is one throttled measurement'); assert.equal(p.rects()[1]!.rects[p.idOf(h2)]!.y, -90);
  p.boxes.set(h2, { top: -90, left: 20, width: 500, height: 40 }); p.w.dispatchEvent(new p.w.Event('resize')); await wait();
  assert.equal(p.rects()[2]!.rects[p.idOf(h2)]!.width, 500);
  p.boxes.set(h2, { top: 30, left: 20, width: 500, height: 40 }); p.w.document.body.insertBefore(p.w.document.createElement('div'), h2); (h2 as HTMLElement).className = 'moved'; await wait(300);
  assert.equal(p.rects().at(-1)!.rects[p.idOf(h2)]!.y, 30, 'a DOM change re-measures');
  p.command('track', { ids: [] }); const count = p.rects().length; p.w.dispatchEvent(new p.w.Event('scroll')); await wait();
  assert.equal(p.rects().length, count, 'stopped'); p.dom.window.close();
});

test('blocks clipped by a scrolling container are not reported until they scroll back into view', async () => {
  const p = await picker('<!doctype html><html><body><div id="box" style="overflow:auto"><p id="inside">Inside text</p></div><p id="free">Free text</p></body></html>');
  const box = p.w.document.getElementById('box')!, inside = p.w.document.getElementById('inside')!, free = p.w.document.getElementById('free')!;
  p.boxes.set(box, { top: 100, left: 0, width: 300, height: 100 }); p.boxes.set(free, { top: 400, left: 0, width: 300, height: 20 });
  p.boxes.set(inside, { top: 150, left: 0, width: 300, height: 20 });
  p.command('track', { ids: [p.idOf(inside), p.idOf(free)] });
  assert.deepEqual(Object.keys(p.rects().at(-1)!.rects).sort(), [p.idOf(inside), p.idOf(free)].sort());
  p.boxes.set(inside, { top: 220, left: 0, width: 300, height: 20 }); p.w.dispatchEvent(new p.w.Event('scroll')); await wait();
  assert.deepEqual(Object.keys(p.rects().at(-1)!.rects), [p.idOf(free)], 'scrolled out of its container: hidden, though still inside the viewport');
  p.boxes.set(inside, { top: 190, left: 0, width: 300, height: 20 }); p.w.dispatchEvent(new p.w.Event('scroll')); await wait();
  assert.equal(Object.keys(p.rects().at(-1)!.rects).length, 2, 'partly visible counts as visible'); p.dom.window.close();
});

test('layout shifts with no scroll, resize or mutation re-measure: images, fonts, size changes and animations', async () => {
  let resized: (() => void) | undefined; const fonts = { target: undefined as EventTarget | undefined };
  const p = await picker(undefined, w => {
    fonts.target = new w.EventTarget(); Object.defineProperty(w.document, 'fonts', { value: fonts.target });
    (w as never as { ResizeObserver: unknown }).ResizeObserver = class { constructor(cb: () => void) { resized = cb; } observe() {} disconnect() {} };
  });
  const h2 = p.w.document.querySelector('h2')!; let y = 10;
  const move = async (fire: () => void) => { const before = p.rects().length; y += 25; p.boxes.set(h2, { top: y, left: 10, width: 100, height: 30 }); fire(); await wait(); assert.equal(p.rects().length, before + 1); assert.equal(p.rects().at(-1)!.rects[p.idOf(h2)]!.y, y); };
  p.command('track', { ids: [p.idOf(h2)] });
  await move(() => p.w.document.body.dispatchEvent(new p.w.Event('load')));
  await move(() => p.w.document.body.dispatchEvent(new p.w.Event('transitionend', { bubbles: true })));
  await move(() => fonts.target!.dispatchEvent(new p.w.Event('loadingdone')));
  await move(() => p.w.dispatchEvent(new p.w.Event('load')));
  await move(() => resized!()); p.dom.window.close();
});

test('picker ignores malformed or forged track and highlight commands', async () => {
  const p = await picker(); const h2 = p.w.document.querySelector('h2')!;
  const id = p.idOf(h2);
  p.command('track', { ids: [id] }, {}); p.command('track', { ids: [id] }, null); assert.equal(p.rects().length, 0, 'forged source');
  for (const ids of [id, [1], [''], ['x'.repeat(201)], Array(MAX_ANCHORS + 1).fill(id), null]) p.command('track', { ids });
  assert.equal(p.rects().length, 0);
  p.w.dispatchEvent(new p.w.MessageEvent('message', { source: p.parent as unknown as Window, data: { channel: 'artifactkit.comments.host', v: 1, session: 'other', type: 'track', ids: [id] } }));
  assert.equal(p.rects().length, 0, 'wrong session');
  p.command('track', { ids: [id] }); assert.equal(p.rects().length, 1);
  p.command('connect'); p.boxes.set(h2, { top: 5, left: 5, width: 50, height: 50 }); p.w.dispatchEvent(new p.w.Event('scroll')); await wait();
  assert.equal(p.rects().length, 1, 'a new connect forgets what was tracked until the host asks again');
  p.dom.window.close();
});

test('highlight outlines a block without scrolling it, follows scroll, and is cleared with null', async () => {
  const p = await picker(); const h2 = p.w.document.querySelector('h2')!;
  let scrolled = 0; (h2 as HTMLElement).scrollIntoView = () => { scrolled++; };
  const overlay = () => p.w.document.querySelector<HTMLElement>('[data-artifactkit-picker]')!;
  p.command('highlight', { id: p.idOf(h2) }); assert.equal(overlay().hidden, false); assert.equal(scrolled, 0);
  p.boxes.set(h2, { top: 200, left: 30, width: 90, height: 20 }); p.w.dispatchEvent(new p.w.Event('scroll')); await wait();
  assert.equal(overlay().style.top, '200px');
  p.command('highlight', { id: null }); assert.equal(overlay().hidden, true);
  p.command('highlight', { id: 'p:missing:1' }); assert.equal(overlay().hidden, true); p.dom.window.close();
});

// ── viewer ────────────────────────────────────────────────────────────────────

const ids = { a: 'p:aaa:1', b: 'p:bbb:1', c: 'h2:ccc:1' };
const anchorsFor = [{ id: ids.c, kind: 'h2', text: 'Launch plan' }, { id: ids.a, kind: 'p', text: 'First paragraph' }, { id: ids.b, kind: 'p', text: 'Second paragraph' }];
let threadNo = 0;
function thread(anchorId: string | null, body: string, extra: { status?: 'open' | 'resolved'; text?: string; origin?: unknown; author?: string } = {}): ThreadView {
  const id = `thr_${String(++threadNo).padStart(16, '0')}` as ThreadId;
  return {
    binding: { status: 'document' },
    thread: {
      id, artifactId: 'art_1', anchor: { anchorId, anchorText: anchorId ? (extra.text ?? anchorsFor.find(a => a.id === anchorId)?.text ?? 'Gone') : null, version: 3 }, status: extra.status ?? 'open',
      comments: [{ id: `${id}_c1`, authorId: 'u', authorName: extra.author ?? 'Ann', body, createdAt: '2026-01-01T00:00:00.000Z', origin: extra.origin ?? null }] as never,
      createdAt: '2026-01-01T00:00:00.000Z', resolvedAt: null,
    },
  };
}

async function widgetViewer(rows: ThreadView[], overrides: Partial<CommentViewerOptions> = {}, narrow = false) {
  const dom = new JSDOM('<!doctype html><iframe title="Artifact"></iframe>', { url: 'https://host.example', pretendToBeVisual: true });
  const win = dom.window;
  const frame = win.document.querySelector('iframe')!;
  frame.getBoundingClientRect = () => ({ left: 100, top: 50, width: 800, height: 600, right: 900, bottom: 650, x: 100, y: 50, toJSON() {} });
  if (narrow) win.matchMedia = ((query: string) => ({ matches: /700/.test(query), media: query, addEventListener() {}, removeEventListener() {} })) as never;
  const sent: Record<string, unknown>[] = [], replies: [string, string][] = [], statuses: [string, string][] = [], states: CommentViewerState[] = [];
  frame.contentWindow!.postMessage = (message: Record<string, unknown>) => { sent.push(message); };
  let failure = '';
  const client: CommentClient = { list: async () => rows, create: async () => {}, reply: async (id, body) => { if (failure) { const message = failure; failure = ''; throw new Error(message); } replies.push([id, body]); }, setStatus: async (id, status) => { statuses.push([id, status]); } };
  const ui = mountCommentViewer({ frame, version: 3, client, canComment: true, canResolve: () => true, widgets: true, onChange: s => states.push(s), ...overrides });
  const shadow = ui.element.shadowRoot!;
  const session = () => sent.filter(m => m.type === 'connect').at(-1)!.session;
  const send = (type: string, extra = {}) => win.dispatchEvent(new win.MessageEvent('message', { source: frame.contentWindow!, data: { ...wire(type, extra), session: session() } }));
  const rects = (value: Record<string, AnchorRect>) => send('anchor-rects', { rects: value });
  const tracks = () => sent.filter(m => m.type === 'track').map(m => m.ids as string[]);
  const markers = () => Array.from(shadow.querySelectorAll<HTMLButtonElement>('button.marker'));
  const pos = (m: HTMLElement) => ({ left: parseInt(m.style.left, 10), top: parseInt(m.style.top, 10) });
  await wait(); send('anchors', { anchors: anchorsFor }); await wait();
  return { dom, win, frame, ui, shadow, sent, send, rects, tracks, markers, pos, replies, statuses, states, failNext: (message: string) => { failure = message; } };
}

test('without widgets nothing new is sent or drawn: default mounts keep their behaviour', async () => {
  const v = await widgetViewer([thread(ids.a, 'hello')], { widgets: false });
  v.rects({ [ids.a]: rect(0, 0) });
  assert.equal(v.shadow.querySelectorAll('.widget-layer, button.marker').length, 0);
  assert.equal(v.sent.some(m => m.type === 'track' || m.type === 'highlight'), false);
  assert.equal(v.ui.element.hasAttribute('data-widgets'), false);
  v.ui.destroy(); assert.equal(v.sent.some(m => m.type === 'track' || m.type === 'highlight'), false); v.dom.window.close();
});

test('widgets track the anchors that have threads, in document order, and place one marker per block beside it', async () => {
  const v = await widgetViewer([thread(ids.b, 'two'), thread(ids.a, 'one'), thread(ids.a, 'one again'), thread(ids.c, 'resolved one', { status: 'resolved' })]);
  assert.deepEqual(v.tracks().at(-1), [ids.a, ids.b], 'open threads only, in document order, no duplicates');
  v.rects({ [ids.a]: rect(10, 100, 600, 40), [ids.b]: rect(10, 300, 300, 40) });
  const [first, second] = v.markers(); assert.equal(v.markers().length, 2);
  assert.equal(first!.textContent, '2', 'two threads on one block share a marker');
  assert.match(first!.getAttribute('aria-label')!, /2 comment threads on First paragraph/); assert.match(second!.getAttribute('aria-label')!, /1 comment thread on Second paragraph/);
  assert.deepEqual(v.pos(first!), { left: 100 + 10 + 600 + 4, top: 50 + 100 });
  assert.deepEqual(v.pos(second!), { left: 100 + 10 + 300 + 4, top: 50 + 300 });
  assert.equal(first!.getAttribute('part'), 'marker'); assert.equal(first!.getAttribute('aria-expanded'), 'false');
  assert.ok(v.shadow.getElementById(first!.getAttribute('aria-controls')!), 'aria-controls points at the card');
  v.ui.destroy(); v.dom.window.close();
});

test('markers clamp to the frame edge, stack instead of overlapping, and hide when their block scrolls away', async () => {
  const v = await widgetViewer([thread(ids.a, 'one'), thread(ids.b, 'two'), thread(ids.c, 'three')]);
  v.rects({ [ids.a]: rect(0, 100, 790, 20), [ids.b]: rect(0, 104, 790, 20), [ids.c]: rect(0, 108, 790, 20) });
  const spots = v.markers().map(m => v.pos(m)), maxLeft = 100 + 800 - 28 - 6;
  assert.ok(spots.every(s => s.left === maxLeft), 'a block as wide as the frame puts its marker on the margin edge');
  const tops = spots.map(s => s.top).sort((x, y) => x - y);
  assert.deepEqual(tops, [150, 182, 214], 'collisions push markers down in reading order by marker size plus gap');
  v.rects({ [ids.a]: rect(0, -500, 10, 20), [ids.b]: rect(0, 4000, 10, 20), [ids.c]: rect(0, 100, 10, 20) });
  const visible = v.markers().filter(m => !m.closest('.wg')!.hasAttribute('hidden'));
  assert.equal(visible.length, 1, 'offscreen blocks hide their markers'); assert.match(visible[0]!.getAttribute('aria-label')!, /Launch plan/);
  v.rects({ [ids.c]: rect(0, 100, 10, 20) }); assert.equal(v.markers().filter(m => !m.closest('.wg')!.hasAttribute('hidden')).length, 1, 'a block with no rectangle has no marker');
  v.ui.destroy(); v.dom.window.close();
});

test('left-side widgets sit before the block', async () => {
  const v = await widgetViewer([thread(ids.a, 'one')], { widgets: { side: 'left' } });
  v.rects({ [ids.a]: rect(200, 100, 300, 20) });
  assert.deepEqual(v.pos(v.markers()[0]!), { left: 100 + 200 - 28 - 4, top: 150 });
  v.ui.destroy(); v.dom.window.close();
});

test('marker positions follow new rectangles and host scroll/resize without rebuilding the markers', async () => {
  const v = await widgetViewer([thread(ids.a, 'one')]);
  v.rects({ [ids.a]: rect(10, 100, 200, 20) }); const marker = v.markers()[0]!;
  v.rects({ [ids.a]: rect(10, 60, 200, 20) });
  assert.equal(v.markers()[0], marker, 'same element, moved'); assert.equal(v.pos(marker).top, 110);
  v.frame.getBoundingClientRect = () => ({ left: 100, top: 20, width: 800, height: 600, right: 900, bottom: 620, x: 100, y: 20, toJSON() {} });
  v.win.dispatchEvent(new v.win.Event('scroll')); v.win.dispatchEvent(new v.win.Event('resize')); await wait();
  assert.equal(v.pos(marker).top, 80); v.ui.destroy(); v.dom.window.close();
});

test('a card opens on click and shows the full thread, a reply box and the agent badge; Escape closes it and returns focus', async () => {
  const origin = { kind: 'agent', agent: 'Claude', client: 'CLI', session: 's1', context: 'Reviewing' };
  const v = await widgetViewer([thread(ids.a, 'Please check the date', { origin }), thread(ids.a, 'second')]);
  v.rects({ [ids.a]: rect(10, 100, 200, 20) });
  const marker = v.markers()[0]!, card = v.shadow.getElementById(marker.getAttribute('aria-controls')!)!;
  assert.equal(card.hidden, true);
  marker.click();
  assert.equal(card.hidden, false); assert.equal(marker.getAttribute('aria-expanded'), 'true'); assert.equal(v.shadow.activeElement, card, 'focus moves into the card');
  assert.match(card.textContent!, /Please check the date/); assert.match(card.textContent!, /second/);
  assert.equal(card.querySelectorAll('.wthread').length, 2); assert.ok(card.querySelector('textarea')); assert.ok(card.querySelector('button.agent-badge'));
  assert.deepEqual(v.sent.filter(m => m.type === 'highlight').map(m => m.id), [ids.a], 'the block is outlined in the frame');
  assert.equal(card.getAttribute('part'), 'widget');
  card.dispatchEvent(new v.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
  assert.equal(card.hidden, true); assert.equal(marker.getAttribute('aria-expanded'), 'false'); assert.equal(v.shadow.activeElement, marker);
  assert.equal(v.sent.filter(m => m.type === 'highlight').at(-1)!.id, null);
  assert.equal(v.shadow.querySelector('aside')!.hidden, true, 'Escape did not also open or close the panel');
  marker.click(); assert.equal(card.hidden, false); marker.click(); assert.equal(card.hidden, true, 'a second click closes it');
  v.ui.destroy(); v.dom.window.close();
});

test('hover and keyboard focus preview a card, one card at a time; an outside press closes a pinned card', async () => {
  const v = await widgetViewer([thread(ids.a, 'one'), thread(ids.b, 'two')]);
  v.rects({ [ids.a]: rect(10, 100, 200, 20), [ids.b]: rect(10, 300, 200, 20) });
  const [m1, m2] = v.markers(), card = (m: HTMLElement) => v.shadow.getElementById(m.getAttribute('aria-controls')!)!;
  m1!.closest('.wg')!.dispatchEvent(new v.win.Event('pointerenter')); assert.equal(card(m1!).hidden, false);
  m1!.closest('.wg')!.dispatchEvent(new v.win.Event('pointerleave')); assert.equal(card(m1!).hidden, true);
  m1!.focus(); assert.equal(card(m1!).hidden, false, 'focus opens');
  m2!.focus(); assert.equal(card(m1!).hidden, true); assert.equal(card(m2!).hidden, false, 'moving focus swaps the card');
  m2!.blur(); assert.equal(card(m2!).hidden, true);
  m1!.click(); assert.equal(card(m1!).hidden, false);
  v.win.document.body.dispatchEvent(new v.win.Event('pointerdown', { bubbles: true, composed: true }));
  assert.equal(card(m1!).hidden, false, 'focus is still inside, as before the browser moves it');
  (v.shadow.activeElement as HTMLElement).blur(); assert.equal(card(m1!).hidden, true, 'the press and the focus leaving close it');
  v.ui.destroy(); v.dom.window.close();
});

test('document threads get a page card and threads whose block is gone are grouped as "Not on this version"', async () => {
  const v = await widgetViewer([thread(null, 'About the whole page'), thread('p:gone:1', 'about a removed block', { text: 'Zzz qqq xxx' }), thread(ids.a, 'normal')]);
  const [page, orphan, block] = v.markers();
  assert.equal(v.markers().length, 3);
  assert.match(page!.getAttribute('aria-label')!, /1 page comment thread/); assert.match(orphan!.getAttribute('aria-label')!, /not on this version/);
  assert.deepEqual(v.tracks().at(-1), [ids.a], 'only bound anchors are tracked; page and orphan cards need no geometry');
  v.rects({ [ids.a]: rect(0, 20, 790, 20) });
  const card = (m: HTMLElement) => v.shadow.getElementById(m.getAttribute('aria-controls')!)!;
  assert.equal(card(orphan!).querySelector('h3')!.textContent, 'Not on this version'); assert.match(card(orphan!).textContent!, /about a removed block/);
  assert.equal(card(page!).querySelector('h3')!.textContent, 'Page comments');
  assert.ok(v.pos(page!).top < v.pos(orphan!).top, 'page, then orphans, stacked at the top of the margin');
  assert.ok(v.pos(block!).top >= v.pos(orphan!).top + 32, 'a block marker does not sit on the fixed cards');
  v.ui.destroy(); v.dom.window.close();
});

test('show, hide and toggle add and remove every widget, track nothing while hidden, and report changes', async () => {
  const v = await widgetViewer([thread(ids.a, 'one'), thread(null, 'page'), thread(ids.b, 'closed', { status: 'resolved' })]);
  v.rects({ [ids.a]: rect(10, 100) });
  assert.equal(v.ui.isShown(), true); assert.equal(v.markers().length, 2);
  v.markers()[1]!.click(); assert.equal(v.sent.filter(m => m.type === 'highlight').at(-1)!.id, ids.a);
  v.ui.hide(); assert.equal(v.ui.isShown(), false);
  assert.equal(v.markers().length, 0); assert.equal(v.shadow.querySelector<HTMLElement>('.widget-layer')!.hidden, true);
  assert.deepEqual(v.tracks().at(-1), [], 'the frame is told to stop measuring'); assert.equal(v.sent.filter(m => m.type === 'highlight').at(-1)!.id, null, 'and to drop the highlight');
  v.ui.hide(); const stateCount = v.states.length; v.ui.hide(); assert.equal(v.states.length, stateCount, 'no change, no callback');
  v.ui.toggle(); assert.equal(v.ui.isShown(), true); assert.equal(v.markers().length, 2); assert.deepEqual(v.tracks().at(-1), [ids.a]);
  v.ui.toggle(); assert.equal(v.ui.isShown(), false); v.ui.show();
  assert.deepEqual(v.states.map(s => s.shown), [true, false, true, false, true]);
  assert.ok(v.states.every(s => s.openCount === 2), 'openCount counts open threads, not resolved ones');
  assert.equal(v.ui.isOpen(), false, 'the panel is separate'); v.ui.open(); assert.equal(v.ui.isOpen(), true);
  v.ui.destroy(); assert.equal(v.sent.at(-1)!.type === 'highlight' || v.sent.at(-1)!.type === 'track' || v.sent.at(-1)!.type === 'mode', true); v.dom.window.close();
});

test('widgets can mount hidden; onChange fires when the open count changes', async () => {
  const rows = [thread(ids.a, 'one')];
  const v = await widgetViewer(rows, { widgets: { shown: false } });
  assert.equal(v.ui.isShown(), false); assert.equal(v.markers().length, 0); assert.equal(v.tracks().length, 0, 'never tracked while hidden');
  assert.deepEqual(v.states, [{ shown: false, openCount: 1 }]);
  rows.push(thread(ids.b, 'two')); await v.ui.refresh(); assert.deepEqual(v.states.at(-1), { shown: false, openCount: 2 });
  v.ui.show(); assert.deepEqual(v.states.at(-1), { shown: true, openCount: 2 }); v.ui.destroy(); v.dom.window.close();
});

test('without widgets, show/hide/toggle drive the Discussion panel and onChange still reports', async () => {
  const v = await widgetViewer([thread(ids.a, 'one')], { widgets: false });
  const aside = v.shadow.querySelector('aside')!;
  v.ui.show(); assert.equal(aside.hidden, false); assert.equal(v.ui.isShown(), true); assert.equal(v.ui.isOpen(), true);
  v.ui.toggle(); assert.equal(aside.hidden, true); v.ui.toggle(); assert.equal(aside.hidden, false); v.ui.hide(); assert.equal(aside.hidden, true);
  assert.equal(v.states.at(-1)!.shown, false); assert.ok(v.states.some(s => s.shown)); v.ui.destroy(); v.dom.window.close();
});

test('HTML in comments, authors and quotes stays inert in markers and cards', async () => {
  const hostile = '<img src=x onerror="globalThis.__pwned=1"><script>globalThis.__pwned=1</script>';
  const v = await widgetViewer([thread(ids.a, hostile, { author: hostile, text: hostile })]);
  v.send('anchors', { anchors: [{ id: ids.a, kind: 'p', text: hostile.slice(0, 150) }] });
  v.rects({ [ids.a]: rect(10, 100) }); v.markers()[0]!.click();
  const card = v.shadow.querySelector('.wcard')!;
  assert.equal(card.querySelectorAll('img, script').length, 0); assert.equal(v.shadow.querySelectorAll('img, script').length, 0);
  assert.match(card.textContent!, /<img src=x/); assert.equal((v.win as never as { __pwned?: number }).__pwned, undefined);
  assert.equal(v.markers()[0]!.querySelectorAll('*').length, 1, 'the marker holds a number and nothing else');
  v.ui.destroy(); v.dom.window.close();
});

test('a reply from a card posts through the client, keeps its draft on the thread, and resolve works from the card', async () => {
  const rows = [thread(ids.a, 'one')];
  const v = await widgetViewer(rows);
  v.rects({ [ids.a]: rect(10, 100) }); v.markers()[0]!.click();
  const area = () => v.shadow.querySelector<HTMLTextAreaElement>('.wcard textarea')!;
  area().value = 'draft text'; area().dispatchEvent(new v.win.Event('input'));
  assert.equal(v.ui.hasDraft(), true); v.send('anchors', { anchors: [...anchorsFor, { id: 'li:zzz:1', kind: 'li', text: 'Late' }] }); await wait();
  assert.equal(area().value, 'draft text', 'an update re-renders without losing the draft');
  v.shadow.querySelector('.wcard form')!.dispatchEvent(new v.win.Event('submit', { cancelable: true })); await wait();
  assert.deepEqual(v.replies, [[rows[0]!.thread.id, 'draft text']]); assert.equal(v.ui.hasDraft(), false);
  const resolve = Array.from(v.shadow.querySelectorAll<HTMLButtonElement>('.wcard .actions button')).find(b => b.textContent === 'Resolve')!;
  resolve.click(); await wait(); assert.deepEqual(v.statuses, [[rows[0]!.thread.id, 'resolved']]);
  v.ui.destroy(); v.dom.window.close();
});

test('"Open in discussion" opens the panel and closes the card', async () => {
  const v = await widgetViewer([thread(ids.a, 'one')]);
  v.rects({ [ids.a]: rect(10, 100) }); const marker = v.markers()[0]!; marker.click();
  Array.from(v.shadow.querySelectorAll<HTMLButtonElement>('.wcard button')).find(b => b.textContent === 'Open in discussion')!.click();
  assert.equal(v.shadow.querySelector('aside')!.hidden, false); assert.equal(marker.getAttribute('aria-expanded'), 'false');
  v.ui.destroy(); v.dom.window.close();
});

test('read-only readers see threads in cards but get no reply box or resolve button', async () => {
  const v = await widgetViewer([thread(ids.a, 'one')], { canComment: false });
  v.rects({ [ids.a]: rect(10, 100) }); v.markers()[0]!.click();
  assert.equal(v.shadow.querySelectorAll('.wcard textarea, .wcard .actions button').length, 0); assert.match(v.shadow.querySelector('.wcard')!.textContent!, /one/);
  v.ui.destroy(); v.dom.window.close();
});

test('under 700px there are no markers: the panel is the surface and a modal bottom sheet', async () => {
  const v = await widgetViewer([thread(ids.a, 'one')], {}, true);
  assert.equal(v.markers().length, 0); assert.equal(v.tracks().length, 0, 'nothing to measure');
  v.ui.open(); assert.equal(v.shadow.querySelector('aside')!.getAttribute('aria-modal'), 'true');
  assert.match(COMMENT_VIEWER_CSS, /@media\(max-width:700px\)\{[^}]*:host\(\[data-widgets\]\) \.widget-layer\{display:none\}/);
  assert.match(COMMENT_VIEWER_CSS, /:host\(\[data-widgets\]\) \.panel\{[^}]*bottom:0/);
  v.ui.destroy(); v.dom.window.close();
});

test('motion is optional: animation only under no-preference, and disabled for reduce', () => {
  assert.match(COMMENT_VIEWER_CSS, /@media\(prefers-reduced-motion:no-preference\)\{\.wcard\{animation/);
  assert.match(COMMENT_VIEWER_CSS, /@media\(prefers-reduced-motion:reduce\)\{\.marker,\.wcard\{animation:none;transition:none\}\}/);
});

test('a navigating frame clears markers until the new document reports, and destroy removes listeners and the layer', async () => {
  const v = await widgetViewer([thread(ids.a, 'one'), thread(null, 'page note')]);
  v.rects({ [ids.a]: rect(10, 100) }); assert.equal(v.markers().length, 2);
  v.frame.dispatchEvent(new v.win.Event('load'));
  assert.equal(v.markers().length, 1, 'anchored threads wait for the new document instead of flashing as "not on this version"');
  assert.match(v.markers()[0]!.getAttribute('aria-label')!, /page comment/);
  v.send('anchors', { anchors: [] }); await wait();
  assert.equal(v.markers().length, 2, 'a completed but empty inventory means the block is gone: the thread moves to "Not on this version"');
  assert.match(v.markers()[1]!.getAttribute('aria-label')!, /not on this version/);
  assert.ok(v.sent.filter(m => m.type === 'track').length >= 2, 'tracking is re-sent to the new document');
  v.ui.destroy(); assert.equal(v.win.document.querySelector('[data-artifactkit-comments]'), null);
  v.win.dispatchEvent(new v.win.Event('scroll')); v.dom.window.close();
});

test('a rebuild keeps focus and caret in the reply box being typed in, not the first one', async () => {
  const v = await widgetViewer([thread(ids.a, 'one'), thread(ids.a, 'two')]);
  v.rects({ [ids.a]: rect(10, 100) }); v.markers()[0]!.click();
  const [first, second] = Array.from(v.shadow.querySelectorAll<HTMLTextAreaElement>('.wcard textarea'));
  second!.focus(); second!.value = 'typing here'; second!.dispatchEvent(new v.win.Event('input')); second!.setSelectionRange(3, 6);
  const threadId = second!.dataset.thread;
  v.send('anchors', { anchors: [...anchorsFor, { id: 'li:zzz:1', kind: 'li', text: 'Late' }] }); await wait();
  const active = v.shadow.activeElement as HTMLTextAreaElement;
  assert.equal(active.tagName, 'TEXTAREA'); assert.equal(active.dataset.thread, threadId); assert.notEqual(active.dataset.thread, first!.dataset.thread);
  assert.equal(active.value, 'typing here'); assert.deepEqual([active.selectionStart, active.selectionEnd], [3, 6]);
  v.ui.destroy(); v.dom.window.close();
});

test('a failed reply or status change shows in the card, even with the panel closed', async () => {
  const rows = [thread(ids.a, 'one')];
  const v = await widgetViewer(rows);
  v.rects({ [ids.a]: rect(10, 100) }); v.markers()[0]!.click();
  const area = v.shadow.querySelector<HTMLTextAreaElement>('.wcard textarea')!;
  area.value = 'will fail'; area.dispatchEvent(new v.win.Event('input'));
  assert.equal(v.shadow.querySelector('aside')!.hidden, true);
  v.failNext('Network down'); v.shadow.querySelector('.wcard form')!.dispatchEvent(new v.win.Event('submit', { cancelable: true })); await wait();
  const alert = v.shadow.querySelector('.wcard [role=alert]')!;
  assert.equal(alert.textContent, 'Network down'); assert.equal(v.shadow.querySelector<HTMLTextAreaElement>('.wcard textarea')!.value, 'will fail', 'the draft is kept');
  v.ui.destroy(); v.dom.window.close();
});

test('a dismissed card stays closed while the pointer or focus is still on its marker', async () => {
  const v = await widgetViewer([thread(ids.a, 'one')]);
  v.rects({ [ids.a]: rect(10, 100) }); const marker = v.markers()[0]!, wrap = marker.closest('.wg')!;
  const card = v.shadow.getElementById(marker.getAttribute('aria-controls')!)!;
  marker.click(); assert.equal(card.hidden, false); card.querySelector<HTMLButtonElement>('.icon')!.click();
  assert.equal(card.hidden, true); assert.equal(v.shadow.activeElement, marker);
  wrap.dispatchEvent(new v.win.Event('pointerenter')); wrap.dispatchEvent(new v.win.Event('pointerleave'));
  assert.equal(card.hidden, true, 'the pointer leaving does not reopen a card the reader closed while focus is on the marker');
  wrap.dispatchEvent(new v.win.Event('pointerenter')); marker.click(); marker.click(); assert.equal(card.hidden, true);
  (v.shadow.activeElement as HTMLElement).blur(); assert.equal(card.hidden, true, 'focus leaving does not reopen it while the pointer is over it');
  wrap.dispatchEvent(new v.win.Event('pointerleave')); assert.equal(card.hidden, true);
  wrap.dispatchEvent(new v.win.Event('pointerenter')); assert.equal(card.hidden, false, 'after both left, the next hover previews again');
  v.ui.destroy(); v.dom.window.close();
});

// ── card placement and sizing ─────────────────────────────────────────────────

/** jsdom has no layout, so give the card a content height and derive its rectangle from the styles the viewer set. */
function stubLayout(v: Awaited<ReturnType<typeof widgetViewer>>, viewport: { width: number; height: number }, frame: { left: number; top: number; width: number; height: number }, natural: (width: number) => number) {
  Object.defineProperty(v.win, 'innerWidth', { value: viewport.width, configurable: true }); Object.defineProperty(v.win, 'innerHeight', { value: viewport.height, configurable: true });
  v.frame.getBoundingClientRect = () => ({ ...frame, right: frame.left + frame.width, bottom: frame.top + frame.height, x: frame.left, y: frame.top, toJSON() {} });
  const proto = v.win.HTMLElement.prototype as unknown as Record<string, unknown>;
  const px = (value: string) => (value === 'none' || value === '' ? Infinity : parseFloat(value));
  Object.defineProperty(proto, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return this.classList.contains('wcard') ? Math.min(natural(parseFloat(this.style.width)), px(this.style.maxHeight)) : 0; } });
  const rectOf = (el: Element) => {
    const s = (el as HTMLElement).style, left = parseFloat(s.left), top = parseFloat(s.top);
    const width = el.classList.contains('wcard') ? parseFloat(s.width) : 28, height = el.classList.contains('wcard') ? Math.min(natural(width), px(s.maxHeight)) : 28;
    return { left, top, width, height, right: left + width, bottom: top + height };
  };
  return { cardRect: (el: Element) => rectOf(el), markerRect: (el: Element) => rectOf(el) };
}
const meets = (a: { left: number; right: number; top: number; bottom: number }, b: { left: number; right: number; top: number; bottom: number }) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const cardOf = (v: Awaited<ReturnType<typeof widgetViewer>>, m: HTMLElement) => v.shadow.getElementById(m.getAttribute('aria-controls')!)!;

test('the card opens in the margin to the right of the marker and never covers its block (reported layout)', async () => {
  const v = await widgetViewer([thread(ids.a, 'one')]);
  const frame = { left: 100, top: 0, width: 1090, height: 958 }, lay = stubLayout(v, { width: 1920, height: 958 }, frame, () => 372);
  const block = rect(20, 178, 640, 60); v.rects({ [ids.a]: block });
  const marker = v.markers()[0]!; marker.click();
  const card = cardOf(v, marker), c = lay.cardRect(card), m = lay.markerRect(marker);
  const blockBox = { left: frame.left + block.x, top: frame.top + block.y, right: frame.left + block.x + block.width, bottom: frame.top + block.y + block.height };
  assert.equal(card.hidden, false);
  assert.ok(c.left >= m.right, `card starts at the marker's right edge (card ${c.left}, marker right ${m.right})`);
  assert.equal(meets(c, blockBox), false, 'does not intersect the commented block');
  assert.ok(c.left >= frame.left && c.right <= frame.left + frame.width && c.top >= frame.top && c.bottom <= frame.top + frame.height, 'inside the viewer');
  assert.equal(c.height, 372, 'sized to its content, not cut off'); assert.equal(card.dataset.placement, 'side');
  v.ui.destroy(); v.dom.window.close();
});

test('a tall card is limited to the viewer height, scrolls its threads, and keeps the footer button and reply box in the card', async () => {
  const v = await widgetViewer([thread(ids.a, 'one'), thread(ids.a, 'two'), thread(ids.a, 'three')]);
  const frame = { left: 100, top: 50, width: 800, height: 600 }, lay = stubLayout(v, { width: 1024, height: 700 }, frame, () => 5000);
  v.rects({ [ids.a]: rect(10, 100, 300, 20) }); const marker = v.markers()[0]!; marker.click();
  const card = cardOf(v, marker), c = lay.cardRect(card);
  assert.ok(c.top >= frame.top && c.bottom <= frame.top + frame.height, 'never taller than the viewer');
  assert.ok(parseFloat(card.style.maxHeight) <= frame.height && parseFloat(card.style.maxHeight) > 0, 'max-height is set from the viewer, in pixels');
  const body = card.querySelector('.wcard-body')!, foot = card.querySelector('.wcard-foot')!;
  assert.equal(body.getAttribute('part'), 'widget-body'); assert.equal(body.querySelectorAll('.wthread').length, 3); assert.ok(body.querySelector('textarea'), 'reply boxes scroll with the threads');
  assert.ok(Array.from(foot.querySelectorAll('button')).some(b => b.textContent === 'Open in discussion'), 'the action button is outside the scrolling body');
  assert.equal(foot.parentElement, card); assert.match(COMMENT_VIEWER_CSS, /\.wcard\{[^}]*display:flex;flex-direction:column[^}]*overflow:hidden/);
  assert.match(COMMENT_VIEWER_CSS, /\.wcard-body\{[^}]*overflow:auto/); assert.match(COMMENT_VIEWER_CSS, /\.wcard-foot\{flex:none/);
  v.ui.destroy(); v.dom.window.close();
});

test('near the bottom and the top of the viewer the card slides to stay inside', async () => {
  const v = await widgetViewer([thread(ids.a, 'one'), thread(ids.b, 'two')]);
  const frame = { left: 100, top: 50, width: 800, height: 600 }, lay = stubLayout(v, { width: 1024, height: 768 }, frame, () => 420);
  v.rects({ [ids.a]: rect(10, 10, 300, 20), [ids.b]: rect(10, 560, 300, 20) });
  const [top, bottom] = v.markers();
  for (const m of [top!, bottom!]) {
    m.click(); const c = lay.cardRect(cardOf(v, m));
    assert.ok(c.top >= frame.top && c.bottom <= frame.top + frame.height, `inside vertically (${c.top}..${c.bottom})`); assert.ok(c.left >= lay.markerRect(m).right, 'still beside the marker, in the margin');
    m.click();
  }
  v.ui.destroy(); v.dom.window.close();
});

test('the card flips only when the margin side would clip, and then not onto the block', async () => {
  const v = await widgetViewer([thread(ids.a, 'one'), thread(null, 'page note')]);
  const frame = { left: 100, top: 50, width: 800, height: 600 }, lay = stubLayout(v, { width: 1024, height: 768 }, frame, () => 200);
  v.rects({ [ids.a]: rect(10, 100, 770, 20) });
  const [page, block] = v.markers();
  // Block as wide as the frame: the marker is clamped to the edge, there is no room beside it, so the card goes below the block.
  block!.click(); const c = lay.cardRect(cardOf(v, block!)), b = { left: 110, top: 150, right: 880, bottom: 170 };
  assert.equal(meets(c, b), false, 'not over the block'); assert.ok(c.right <= frame.left + frame.width && c.left >= frame.left); assert.equal(cardOf(v, block!).dataset.placement, 'below');
  block!.click();
  // The page card has no block: with its marker on the right edge it opens leftward, inside the viewer.
  page!.click(); const p = lay.cardRect(cardOf(v, page!));
  assert.equal(cardOf(v, page!).dataset.placement, 'opposite'); assert.ok(p.left >= frame.left && p.right <= frame.left + frame.width);
  v.ui.destroy(); v.dom.window.close();
});

test('side: left opens the card to the left of the marker, mirrored', async () => {
  const v = await widgetViewer([thread(ids.a, 'one')], { widgets: { side: 'left' } });
  const frame = { left: 100, top: 50, width: 800, height: 600 }, lay = stubLayout(v, { width: 1024, height: 768 }, frame, () => 240);
  const block = rect(420, 100, 300, 20); v.rects({ [ids.a]: block });
  const marker = v.markers()[0]!; marker.click(); const c = lay.cardRect(cardOf(v, marker)), m = lay.markerRect(marker);
  assert.equal(c.right, m.left, 'card ends at the marker\'s left edge'); assert.equal(cardOf(v, marker).dataset.placement, 'side');
  assert.equal(meets(c, { left: 520, top: 150, right: 820, bottom: 170 }), false);
  v.ui.destroy(); v.dom.window.close();
});

test('a card squeezed narrower than 320px is re-measured at that width, so wrapping cannot push it out of the viewer', async () => {
  const v = await widgetViewer([thread(ids.a, 'one')]);
  const frame = { left: 100, top: 0, width: 800, height: 700 }, lay = stubLayout(v, { width: 1024, height: 700 }, frame, width => (width < 320 ? 450 : 300));
  // Marker near the right edge (216px of room after the frame inset) and low in the viewer: 300px at 320 would fit, 450px at 216 would not.
  v.rects({ [ids.a]: rect(10, 480, 540, 20) });
  const marker = v.markers()[0]!; marker.click();
  const card = cardOf(v, marker), c = lay.cardRect(card);
  assert.ok(c.width < 320, `squeezed (${c.width})`); assert.equal(c.height, 450, 'height measured at the squeezed width');
  assert.ok(c.top >= frame.top && c.bottom <= frame.top + frame.height, `inside the viewer (${c.top}..${c.bottom})`);
  v.ui.destroy(); v.dom.window.close();
});

test('a card placed below its block stays reachable by hover: an invisible bridge joins it to the marker inside the same hover area', async () => {
  const v = await widgetViewer([thread(ids.a, 'one')]);
  const frame = { left: 100, top: 50, width: 800, height: 600 }, lay = stubLayout(v, { width: 1024, height: 768 }, frame, () => 200);
  v.rects({ [ids.a]: rect(10, 100, 770, 60) });
  const marker = v.markers()[0]!, wrap = marker.closest('.wg')!, card = cardOf(v, marker), bridge = wrap.querySelector<HTMLElement>('.wbridge')!;
  assert.equal(bridge.hidden, true, 'no bridge while the card is closed');
  wrap.dispatchEvent(new v.win.Event('pointerenter')); assert.equal(card.dataset.placement, 'below');
  const m = lay.markerRect(marker), c = lay.cardRect(card), top = parseFloat(bridge.style.top), bottom = top + parseFloat(bridge.style.height), left = parseFloat(bridge.style.left), right = left + parseFloat(bridge.style.width);
  assert.equal(bridge.hidden, false); assert.ok(wrap.contains(bridge), 'inside the wrapper whose pointerleave closes the card');
  assert.equal(top, m.bottom); assert.equal(bottom, c.top, 'no hole between the marker and the card');
  assert.ok(left >= m.left && right <= m.right && right > left, 'as wide as the marker, so it does not cover the block text');
  wrap.dispatchEvent(new v.win.Event('pointerleave')); assert.equal(card.hidden, true); assert.equal(bridge.hidden, true);
  v.rects({ [ids.a]: rect(10, 100, 300, 20) }); wrap.dispatchEvent(new v.win.Event('pointerenter'));
  assert.equal(card.dataset.placement, 'side'); assert.equal(bridge.hidden, true, 'no bridge when the card touches the marker');
  v.ui.destroy(); v.dom.window.close();
});

test('markers stack above hover bridges, and a long title is clamped so the header cannot crowd out the footer', async () => {
  const z = (selector: string) => Number(new RegExp(`${selector.replace('.', '\\.')}\\{[^}]*z-index:(\\d+)`).exec(COMMENT_VIEWER_CSS)?.[1]);
  assert.ok(z('.marker') > z('.wbridge'), 'a bridge never intercepts another widget\'s marker'); assert.ok(z('.wcard') > z('.marker'), 'cards still cover markers');
  assert.match(COMMENT_VIEWER_CSS, /\.wcard-head h3\{[^}]*-webkit-line-clamp:2[^}]*overflow:hidden/);
  const long = 'x'.repeat(160), v = await widgetViewer([thread(ids.a, 'one', { text: long })]);
  const h3 = v.shadow.querySelector<HTMLElement>('.wcard h3')!; assert.equal(h3.title, h3.textContent, 'the full title stays available on hover');
  v.ui.destroy(); v.dom.window.close();
});
