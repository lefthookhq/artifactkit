import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { COMMENT_PICKER_SCRIPT, withCommentPicker } from '../src/browser/comment-picker.ts';
import { isPickerMessage } from '../src/browser/comment-protocol.ts';
import { createCommentHost } from '../src/browser/comment-host.ts';
import { mountCommentViewer, type CommentViewerOptions } from '../src/browser/comment-viewer.ts';
import { mountVersionShelf } from '../src/browser/version-shelf.ts';
import { createCommentClient, type CommentClient, type NewComment } from '../src/browser/comment-client.ts';
import type { CommentAnchor } from '../src/browser/comment-protocol.ts';
import type { ThreadView } from '../src/application/comments.ts';
import type { ThreadId } from '../src/domain/comment/thread.ts';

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

function viewer(clientOverrides: Partial<CommentClient> = {}, canComment = true, viewerActions?: CommentViewerOptions['viewerActions']) {
  const dom = new JSDOM('<!doctype html><iframe title="Artifact"></iframe>', { url: 'https://host.example', pretendToBeVisual: true });
  const frame = dom.window.document.querySelector('iframe')!;
  const sent: Record<string, unknown>[] = [], created: NewComment[] = [];
  frame.contentWindow!.postMessage = (message: Record<string, unknown>) => { sent.push(message); };
  const client: CommentClient = { list: async () => [], create: async input => { created.push(input); }, reply: async () => {}, setStatus: async () => {}, ...clientOverrides };
  const ui = mountCommentViewer({ frame, version: 3, client, canComment, ...(viewerActions ? { viewerActions } : {}) });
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

// ── ADR 0010: the agent badge ─────────────────────────────────────────────────

const AGENT_ORIGIN = { kind: 'agent', agent: 'Claude Fable 5.2', client: 'Claude Code', session: 'sess_01.abc', context: 'Reviewing the Q3 plan' } as const;

function threadWith(comments: { authorName: string; body: string; origin?: unknown }[]): ThreadView {
  return {
    binding: { status: 'document' },
    thread: {
      id: 'thr_aaaaaaaaaaaaaaaa' as ThreadId, artifactId: 'art_1', anchor: { anchorId: null, anchorText: null, version: 3 }, status: 'open',
      comments: comments.map((c, i) => ({ id: `thr_aaaaaaaaaaaaaaaa_c${i + 1}`, authorId: 'u', createdAt: '2026-01-01T00:00:00.000Z', origin: null, ...c })) as never,
      createdAt: '2026-01-01T00:00:00.000Z', resolvedAt: null,
    },
  };
}

test('legacy comment trigger stays a one-click icon until viewer actions opt into the pill', async () => {
  const legacy = viewer({ list: async () => [threadWith([{ authorName: 'A', body: 'note' }])] }); await tick();
  const trigger = legacy.shadow.querySelector<HTMLButtonElement>('button[part="trigger"]')!;
  assert.ok(trigger, 'legacy launcher remains a part=trigger button');
  assert.equal(trigger.querySelector('.badge')?.textContent, '1');
  trigger.click(); assert.equal(legacy.shadow.querySelector('aside')!.hidden, false, 'one click opens comments');
  legacy.ui.destroy(); legacy.dom.window.close();

  const actions = viewer({}, true, { share: { onClick() {} } }); await tick();
  assert.equal(actions.shadow.querySelector('button[part="trigger"]'), null, 'the pill is opt-in');
  const controls = actions.shadow.querySelector('[data-artifactkit-viewer-controls]')!;
  assert.ok(controls);
  assert.deepEqual(Array.from(controls.shadowRoot!.querySelectorAll('[data-action]'), el => el.textContent), ['Comments (0)', 'Share']);
  actions.ui.destroy(); actions.dom.window.close();
});

async function openViewer(comments: Parameters<typeof threadWith>[0]) {
  const f = viewer({ list: async () => [threadWith(comments)] });
  f.ui.open(); await tick();
  const badges = () => Array.from(f.shadow.querySelectorAll<HTMLButtonElement>('button.agent-badge'));
  const cards = () => Array.from(f.shadow.querySelectorAll<HTMLElement>('.origin-card'));
  const fire = (el: Element, type: string, init: EventInit = {}) => el.dispatchEvent(new f.dom.window.Event(type, { bubbles: true, composed: true, ...init }));
  const key = (el: Element, name: string) => el.dispatchEvent(new f.dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, composed: true, cancelable: true }));
  return { ...f, badges, cards, fire, key };
}

test('history modal suppresses comment shortcuts and the host cannot replace the internal comments action', async () => {
  const historyEntry = { id: 'rev_1', version: 2, createdAt: '2026-01-01T00:00:00.000Z' };
  let shelf: ReturnType<typeof mountVersionShelf> | undefined, hostileCommentsCalled = false;
  const f = viewer({}, true, {
    history: { onClick: () => shelf?.open() },
    comments: { onClick: () => { hostileCommentsCalled = true; } },
  } as unknown as CommentViewerOptions['viewerActions']);
  shelf = mountVersionShelf({ frame: f.frame, currentVersion: 3, versions: [historyEntry], onSelect() {}, trigger: false });
  await tick();
  const controls = f.shadow.querySelector('[data-artifactkit-viewer-controls]')!.shadowRoot!;
  controls.querySelector<HTMLButtonElement>('[data-action="comments"]')!.click();
  assert.equal(f.shadow.querySelector('aside')!.hidden, false, 'the internal comments callback wins');
  assert.equal(hostileCommentsCalled, false);
  const panel = f.shadow.querySelector('aside')!;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  const shortcut = new f.dom.window.KeyboardEvent('keydown', { key: 'm', bubbles: true, composed: true, cancelable: true });
  panel.querySelector('button')!.dispatchEvent(shortcut);
  assert.equal(shortcut.defaultPrevented, true, 'mobile comments retain their own shortcuts');
  f.ui.close();
  controls.querySelector<HTMLButtonElement>('[data-action="history"]')!.click();
  const shelfShadow = f.dom.window.document.querySelector('[data-artifactkit-version-shelf]')!.shadowRoot!;
  const close = shelfShadow.querySelector<HTMLButtonElement>('.close')!;
  assert.equal(shelfShadow.querySelector('[role="dialog"]')!.getAttribute('aria-modal'), 'true');
  f.send('anchors', { anchors: [anchor] });
  for (const key of ['m', 'c']) {
    const event = new f.dom.window.KeyboardEvent('keydown', { key, bubbles: true, composed: true, cancelable: true });
    close.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false, `${key} is left to the history modal while it is open`);
  }
  assert.equal(f.shadow.querySelector('aside')!.hidden, true, 'm does not open comments behind history');
  assert.equal(controls.querySelector('.ak-viewer-launcher')!.textContent?.trim(), 'View', 'c does not start element selection');
  assert.equal(shelfShadow.querySelector<HTMLElement>('[role="dialog"]')!.hidden, false);
  shelf.destroy(); f.ui.destroy(); f.dom.window.close();
});

test('a comment without an origin renders no badge and no card', async () => {
  const f = await openViewer([{ authorName: 'Sean', body: 'Human note' }]);
  assert.equal(f.badges().length, 0);
  assert.equal(f.cards().length, 0);
  assert.match(f.shadow.textContent!, /Human note/);
  assert.doesNotMatch(f.shadow.textContent!, /Reported by the agent/);
  f.ui.destroy(); f.dom.window.close();
});

test('an origin adds a real button beside the byline, with a labelled, described, hidden card', async () => {
  const f = await openViewer([{ authorName: 'Claude Fable 5.2 for Sean', body: 'Agent note', origin: AGENT_ORIGIN }, { authorName: 'Sean', body: 'Human reply' }]);
  assert.equal(f.badges().length, 1, 'only the agent comment gets one');
  const badge = f.badges()[0]!, card = f.cards()[0]!;
  assert.equal(badge.tagName, 'BUTTON');
  assert.equal(badge.type, 'button');
  assert.equal(badge.getAttribute('part'), 'agent-badge');
  assert.equal(badge.parentElement?.previousElementSibling?.tagName, 'STRONG', 'it sits beside the byline');
  assert.equal(badge.getAttribute('aria-describedby'), card.id);
  assert.equal(badge.getAttribute('aria-expanded'), 'false');
  assert.equal(card.hidden, true);
  assert.equal(card.getAttribute('aria-labelledby'), card.querySelector('.origin-title')!.id);
  assert.equal(card.querySelector('.origin-title')!.textContent, 'Reported by the agent');
  const fields = Array.from(card.querySelectorAll('dt, dd'), el => el.textContent);
  assert.deepEqual(fields, ['Agent', 'Claude Fable 5.2', 'Client', 'Claude Code', 'Session', 'sess_01.abc', 'Context', 'Reviewing the Q3 plan']);
  assert.match(card.textContent!, /not verified/);
  f.ui.destroy(); f.dom.window.close();
});

test('absent optional fields are not listed', async () => {
  const f = await openViewer([{ authorName: 'Bot for Sean', body: 'n', origin: { kind: 'agent', agent: 'Bot' } }]);
  assert.deepEqual(Array.from(f.cards()[0]!.querySelectorAll('dt'), el => el.textContent), ['Agent']);
  f.ui.destroy(); f.dom.window.close();
});

test('hover opens the card and leaving closes it', async () => {
  const f = await openViewer([{ authorName: 'A', body: 'n', origin: AGENT_ORIGIN }]);
  const badge = f.badges()[0]!, card = f.cards()[0]!;
  f.fire(badge, 'pointerenter'); assert.equal(card.hidden, false); assert.equal(badge.getAttribute('aria-expanded'), 'true');
  f.fire(badge, 'pointerleave'); assert.equal(card.hidden, true); assert.equal(badge.getAttribute('aria-expanded'), 'false');
  f.fire(badge, 'pointerenter'); f.fire(badge, 'pointerleave'); f.fire(card, 'pointerenter');
  assert.equal(card.hidden, false, 'the pointer can travel from the badge onto the card');
  f.fire(card, 'pointerleave'); assert.equal(card.hidden, true);
  f.ui.destroy(); f.dom.window.close();
});

test('keyboard focus opens the card, blur closes it, and Escape closes the card before the panel', async () => {
  const f = await openViewer([{ authorName: 'A', body: 'n', origin: AGENT_ORIGIN }]);
  const badge = f.badges()[0]!, card = f.cards()[0]!, panel = f.shadow.querySelector('aside')!;
  badge.focus(); assert.equal(card.hidden, false, 'focus opens it');
  badge.blur(); assert.equal(card.hidden, true, 'blur closes it');

  badge.focus(); assert.equal(card.hidden, false);
  f.key(badge, 'Escape');
  assert.equal(card.hidden, true, 'Escape closes the card');
  assert.equal(panel.hidden, false, 'and only the card');
  f.key(panel, 'Escape');
  assert.equal(panel.hidden, true, 'a second Escape closes the panel');
  f.ui.destroy(); f.dom.window.close();
});

test('a tap (click) pins the card, a second tap or an outside press dismisses it, one card at a time', async () => {
  const f = await openViewer([{ authorName: 'A', body: 'one', origin: AGENT_ORIGIN }, { authorName: 'B', body: 'two', origin: { ...AGENT_ORIGIN, agent: 'Other agent' } }]);
  const [first, second] = f.badges() as [HTMLButtonElement, HTMLButtonElement];
  const [cardOne, cardTwo] = f.cards() as [HTMLElement, HTMLElement];
  first.click(); assert.equal(cardOne.hidden, false);
  f.fire(first, 'pointerleave'); assert.equal(cardOne.hidden, false, 'a tap stays open without the pointer');
  first.click(); assert.equal(cardOne.hidden, true, 'tap again closes');

  first.click(); second.click();
  assert.equal(cardOne.hidden, true); assert.equal(cardTwo.hidden, false, 'opening another closes the first');
  f.dom.window.document.body.dispatchEvent(new f.dom.window.Event('pointerdown', { bubbles: true }));
  assert.equal(cardTwo.hidden, true, 'a press outside dismisses');
  f.ui.destroy(); f.dom.window.close();
});

test('HTML in origin fields and bylines is inert text: no elements, no handlers, nothing parsed', async () => {
  const hostile = { kind: 'agent', agent: '<img src=x onerror="window.pwned=1">', client: '<b>bold</b>', session: 'sess_1', context: '<script>window.pwned=1</script> &amp; <a href="javascript:1">x</a>' };
  const f = await openViewer([{ authorName: '<img src=x onerror="window.pwned=1"> for Sean', body: '<b>body</b>', origin: hostile }]);
  const card = f.cards()[0]!;
  assert.equal(card.querySelector('img, b, script, a, svg, iframe'), null);
  assert.equal(f.shadow.querySelector('stream img, .thread img, .thread b, .thread script'), null);
  assert.equal(card.querySelectorAll('dd')[0]!.textContent, hostile.agent);
  assert.equal(card.querySelectorAll('dd')[1]!.textContent, hostile.client);
  assert.equal(card.querySelectorAll('dd')[3]!.textContent, hostile.context);
  assert.equal((f.dom.window as unknown as { pwned?: number }).pwned, undefined);
  f.ui.destroy(); f.dom.window.close();
});

test('a malformed origin from a server is ignored rather than rendered', async () => {
  const f = await openViewer([
    { authorName: 'A', body: 'too long', origin: { kind: 'agent', agent: 'x'.repeat(200) } },
    { authorName: 'B', body: 'wrong kind', origin: { kind: 'human', agent: 'x' } },
    { authorName: 'C', body: 'junk', origin: 'agent' },
  ]);
  assert.equal(f.badges().length, 0);
  assert.equal(f.cards().length, 0);
  f.ui.destroy(); f.dom.window.close();
});

test('a refresh closes an open card instead of leaving it stranded', async () => {
  const f = await openViewer([{ authorName: 'A', body: 'n', origin: AGENT_ORIGIN }]);
  f.badges()[0]!.click(); assert.equal(f.cards()[0]!.hidden, false);
  await f.ui.refresh();
  assert.equal(f.cards().every(card => card.hidden), true);
  f.ui.destroy(); f.dom.window.close();
});

test('closing history then opening the mobile comments panel inside the close animation keeps the frame inert', async () => {
  const { mock } = await import('node:test');
  const dom = new JSDOM('<!doctype html><iframe title="Artifact"></iframe>', { url: 'https://host.example', pretendToBeVisual: true });
  (dom.window as unknown as { matchMedia: unknown }).matchMedia = (query: string) => ({ matches: query.includes('max-width'), media: query, addEventListener() {}, removeEventListener() {} });
  const frame = dom.window.document.querySelector('iframe')!;
  const client: CommentClient = { list: async () => [], create: async () => {}, reply: async () => {}, setStatus: async () => {} };
  let shelf: ReturnType<typeof mountVersionShelf> | undefined;
  const ui = mountCommentViewer({ frame, version: 3, client, canComment: true, viewerActions: { history: { onClick: () => shelf?.open() } } });
  shelf = mountVersionShelf({ frame, currentVersion: 3, versions: [{ id: 'r', version: 2, createdAt: '2026-01-01T00:00:00.000Z' }], onSelect() {}, trigger: false });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    shelf.open(); shelf.close();
    ui.open();
    assert.equal(frame.inert, true, 'comments panel is modal on a phone');
    mock.timers.tick(460);
    assert.equal(frame.inert, true, 'the shelf cleanup must not hand the artifact back behind aria-modal');
  } finally { mock.timers.reset(); }
  shelf.destroy(); ui.destroy(); dom.window.close();
});
