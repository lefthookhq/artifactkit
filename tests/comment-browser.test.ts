import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { COMMENT_PICKER_SCRIPT, withCommentPicker } from '../src/browser/comment-picker.ts';
import { isPickerMessage } from '../src/browser/comment-protocol.ts';
import { createCommentHost } from '../src/browser/comment-host.ts';
import { mountCommentViewer } from '../src/browser/comment-viewer.ts';
import { createCommentClient, type CommentClient, type NewComment } from '../src/browser/comment-client.ts';
import type { CommentAnchor } from '../src/browser/comment-protocol.ts';

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
const anchor = { id: 'h2:hello:1', kind: 'h2', text: 'Launch plan' };
const wire = (type: string, extra = {}) => ({ channel: 'artifactkit.comments', v: 1, session: 'test-session', type, ...extra });

test('comment messages reject malformed, duplicate, unbounded and version-mismatched anchors', () => {
  assert.equal(isPickerMessage(wire('selected', { anchor })), true);
  for (const message of [wire('selected', { anchor: { ...anchor, text: 'x'.repeat(161) } }), wire('anchors', { anchors: [anchor, anchor] }), wire('anchors', { anchors: Array(1501).fill(anchor) }), wire('selected', { anchor: { ...anchor, kind: 'img' } }), { ...wire('cancelled'), v: 2 }, { ...wire('cancelled'), session: '' }]) assert.equal(isPickerMessage(message), false);
});

test('host accepts only mounted frame and current session; teardown rejects late events', () => {
  const sent: Record<string, unknown>[] = [], selected: CommentAnchor[] = [];
  const frame = { postMessage: (message: Record<string, unknown>) => sent.push(message) } as unknown as Window;
  const host = createCommentHost({ frame: () => frame, onSelect: value => selected.push(value) });
  host.connect(); const session = sent[0]!.session;
  const event = (source: unknown, nonce: unknown) => ({ source, data: { ...wire('selected', { anchor }), session: nonce } } as MessageEvent);
  host.onMessage(event({}, session)); host.onMessage(event(frame, 'old')); assert.equal(selected.length, 0);
  host.onMessage(event(frame, session)); assert.equal(selected.length, 1);
  host.reset(); host.onMessage(event(frame, session)); assert.equal(selected.length, 1);
  host.destroy(); host.onMessage(event(frame, sent.at(-1)!.session)); assert.equal(selected.length, 1);
});

test('picker injects once without changing stored input, ignores forged parent, preserves normal clicks and excludes field values', async () => {
  const html = '<!doctype html><html><body><h2>Launch plan</h2><button id="normal">Run</button><textarea>private-value</textarea><p hidden>hidden-value</p></body></html>';
  assert.ok(withCommentPicker(html).startsWith(html));
  assert.equal((withCommentPicker(withCommentPicker(html)).match(/id="artifactkit-comment-picker"/g) ?? []).length, 1);
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, messages: Record<string, unknown>[] = [];
  const parent = { postMessage: (message: Record<string, unknown>) => messages.push(message) };
  Object.defineProperty(w, 'parent', { value: parent });
  w.Element.prototype.getBoundingClientRect = () => ({ top: 10, left: 10, width: 100, height: 30, right: 110, bottom: 40, x: 10, y: 10, toJSON() {} });
  w.eval(COMMENT_PICKER_SCRIPT); w.document.dispatchEvent(new w.Event('DOMContentLoaded')); await tick();
  const command = (type: string, source: unknown = parent, extra = {}) => w.dispatchEvent(new w.MessageEvent('message', { source: source as Window, data: { channel: 'artifactkit.comments.host', v: 1, session: 'test-session', type, ...extra } }));
  command('connect');
  const inventory = messages.find(m => m.type === 'anchors')!;
  assert.ok(inventory); assert.doesNotMatch(JSON.stringify(inventory), /private-value|hidden-value/);
  const control = w.document.querySelector('button')!;
  let event = new w.MouseEvent('click', { bubbles: true, cancelable: true }); control.dispatchEvent(event); assert.equal(event.defaultPrevented, false);
  command('mode', {}, { enabled: true }); event = new w.MouseEvent('click', { bubbles: true, cancelable: true }); control.dispatchEvent(event); assert.equal(event.defaultPrevented, false);
  command('mode', parent, { enabled: true });
  event = new w.MouseEvent('click', { bubbles: true, cancelable: true }); w.document.querySelector('h2')!.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true); assert.equal((messages.find(m => m.type === 'selected')!.anchor as CommentAnchor).kind, 'h2');
  command('mode', parent, { enabled: true }); w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok(messages.some(m => m.type === 'cancelled')); assert.equal(w.document.querySelector('h2')!.hasAttribute('tabindex'), false);
  dom.window.close();
});

function viewer(clientOverrides: Partial<CommentClient> = {}, canComment = true) {
  const dom = new JSDOM('<!doctype html><iframe title="Artifact"></iframe>', { url: 'https://host.example', pretendToBeVisual: true });
  const frame = dom.window.document.querySelector('iframe')!;
  const sent: Record<string, unknown>[] = [], created: NewComment[] = [];
  frame.contentWindow!.postMessage = (message: Record<string, unknown>) => { sent.push(message); };
  const client: CommentClient = { list: async () => [], create: async input => { created.push(input); }, reply: async () => {}, setStatus: async () => {}, ...clientOverrides };
  const ui = mountCommentViewer({ frame, version: 3, client, canComment });
  const shadow = ui.element.shadowRoot!;
  const send = (type: string, extra = {}) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { source: frame.contentWindow!, data: { ...wire(type, extra), session: sent[0]!.session } }));
  return { dom, frame, created, ui, shadow, send };
}

test('viewer starts collapsed, posts selected displayed-version anchors, and keeps chrome outside the frame', async () => {
  const { dom, ui, shadow, send, created } = viewer(); await tick();
  assert.equal(shadow.querySelector('aside')!.hidden, true); send('anchors', { anchors: [anchor] }); ui.startSelection(); send('selected', { anchor });
  assert.equal(shadow.querySelector('aside')!.hidden, false);
  const input = shadow.querySelector('textarea')!; input.value = 'Please change the date'; input.dispatchEvent(new dom.window.Event('input'));
  shadow.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true })); await tick();
  assert.deepEqual(created, [{ body: 'Please change the date', version: 3, anchorId: anchor.id, anchorText: anchor.text }]);
  assert.equal(ui.hasDraft(), false); ui.destroy(); assert.equal(dom.window.document.querySelector('[data-artifactkit-comments]'), null); dom.window.close();
});

test('failed posts preserve drafts across panel close and read-only viewers cannot write', async () => {
  const f = viewer({ create: async () => { throw new Error('Offline. Try again.'); } }); await tick(); f.ui.open();
  const input = f.shadow.querySelector('textarea')!; input.value = 'Keep this draft'; input.dispatchEvent(new f.dom.window.Event('input'));
  f.shadow.querySelector('form')!.dispatchEvent(new f.dom.window.Event('submit', { cancelable: true })); await tick();
  f.ui.close(); f.ui.open(); assert.equal(input.value, 'Keep this draft'); assert.equal(f.ui.hasDraft(), true); assert.match(f.shadow.textContent!, /Offline/);
  f.ui.setPermissions(false); f.shadow.querySelector('form')!.dispatchEvent(new f.dom.window.Event('submit', { cancelable: true })); assert.equal(f.shadow.querySelector('form')!.hidden, true);
  f.ui.destroy(); f.dom.window.close();
});


test('the standard comment client invalidates changed threads by default and supports manual-only hosts', async (t) => {
  const calls: number[] = [];
  const fetcher: typeof fetch = async (input) => {
    const after = Number(new URL(String(input)).searchParams.get('after'));
    calls.push(after);
    const events = after === 0 ? [
      { seq: 1, event: { type: 'comment.created' } },
      { seq: 2, event: { type: 'comment.thread.resolved' } },
    ] : [];
    return Response.json({ events, cursor: 2 });
  };
  const options = { baseUrl: 'https://kit.test', artifactId: 'art_notes', fetch: fetcher };
  const client = createCommentClient(options);
  let refreshes = 0;
  t.after(client.subscribe!(() => { refreshes++; }));
  await tick();
  assert.equal(refreshes, 1, 'refresh once for the whole batch');
  assert.deepEqual(calls, [0, 2]);
  assert.equal(createCommentClient({ ...options, live: false }).subscribe, undefined);
});
