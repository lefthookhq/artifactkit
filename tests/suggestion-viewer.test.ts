/** The suggestion card and the suggest form: what a reviewer sees is text, and what they press is what the server is asked. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mountCommentViewer, type CommentViewerOptions } from '../src/browser/comment-viewer.ts';
import { createCommentClient, type CommentClient } from '../src/browser/comment-client.ts';
import { visibleText, type SuggestionClient } from '../src/browser/comment-suggestions.ts';
import type { SuggestionPreview } from '../src/application/suggestions.ts';
import type { ThreadView } from '../src/application/comments.ts';
import type { Suggestion } from '../src/domain/comment/suggestion.ts';
import type { ThreadId } from '../src/domain/comment/thread.ts';

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const ID = 'sug_aaaaaaaaaaaaaaaa_1';
const HOSTILE = '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>';
const anchor = { id: 'p:abc:1', kind: 'p', text: 'The price is ten' };
const suggestion = (extra: Partial<Suggestion> = {}): Suggestion => ({
  id: ID, baseVersion: 2, edits: [{ oldStr: 'ten', newStr: 'twelve' }], status: 'pending', handoffId: null,
  resultVersion: null, decidedBy: null, decidedAt: null, reason: null, autoAccepted: false, ...extra,
});
const row = (extra: Partial<Suggestion> = {}, names: { authorName?: string; body?: string } = {}, anchorId: string | null = null): ThreadView => ({
  thread: {
    id: 'thr_aaaaaaaaaaaaaaaa' as ThreadId, artifactId: 'art_0000000000000000', anchor: { anchorId, anchorText: anchorId && 'The price is ten', version: 2 }, status: 'open',
    comments: [{ id: 'thr_aaaaaaaaaaaaaaaa_c1', authorId: 'gail', authorName: 'Gail', body: 'Why', origin: null, suggestion: suggestion(extra), createdAt: '2026-01-01T00:00:00.000Z', ...names }],
    createdAt: '2026-01-01T00:00:00.000Z', resolvedAt: null,
  },
  binding: { status: 'document' },
} as ThreadView);
const preview = (extra: Partial<SuggestionPreview> = {}): SuggestionPreview => ({
  id: ID, threadId: 'thr_aaaaaaaaaaaaaaaa', status: 'pending', baseVersion: 2, currentVersion: 3, applies: true, rebasedFrom: 2,
  hunks: [{ before: 'The price is ', removed: 'ten', added: 'twelve', after: ' dollars' }], ...extra,
});

async function mount(options: {
  suggestions?: CommentViewerOptions['suggestions']; client?: Partial<SuggestionClient> | null; rows?: () => ThreadView[]; widgets?: boolean; canComment?: boolean;
} = {}) {
  const dom = new JSDOM('<!doctype html><iframe title="Artifact"></iframe>', { url: 'https://host.example', pretendToBeVisual: true, runScripts: 'outside-only' });
  const { window } = dom;
  const frame = window.document.querySelector('iframe')!;
  const sent: Record<string, unknown>[] = [];
  frame.contentWindow!.postMessage = (message: Record<string, unknown>) => { sent.push(message); };
  const calls: unknown[][] = [];
  const log = (name: string, answer: unknown) => async (...args: unknown[]) => { calls.push([name, ...args]); return answer as never; };
  const client: CommentClient = {
    list: async () => (options.rows ?? (() => [row()]))(), create: async () => {}, reply: async () => {}, setStatus: async () => {},
    ...(options.client === null ? {} : { suggestions: {
      block: log('block', { text: 'The price is ten dollars & tax, in full', editable: true, reason: null }), propose: log('propose', {}), preview: log('preview', preview()),
      accept: log('accept', {}), reject: log('reject', {}), withdraw: log('withdraw', {}), ...options.client,
    } }),
  };
  const ui = mountCommentViewer({
    frame, version: 3, client, canComment: options.canComment ?? true, ...(options.suggestions ? { suggestions: options.suggestions } : {}), ...(options.widgets ? { widgets: true } : {}),
  });
  const shadow = ui.element.shadowRoot!;
  const send = (type: string, extra = {}) => window.dispatchEvent(new window.MessageEvent('message', {
    source: frame.contentWindow!, data: { channel: 'artifactkit.comments', v: 1, type, ...extra, session: sent[0]!.session },
  }));
  await tick();
  const card = () => shadow.querySelector<HTMLElement>('.stream .suggestion');
  const press = async (text: string, within: ParentNode = shadow) => {
    const found = Array.from(within.querySelectorAll('button')).find((b) => b.textContent === text && !b.closest('[hidden]'));
    assert.ok(found, `no "${text}" button`); found.click(); await tick();
  };
  const type = (el: HTMLTextAreaElement, value: string) => { el.value = value; el.dispatchEvent(new window.Event('input', { bubbles: true })); };
  return { ui, shadow, send, calls, card, press, type, window, done: () => { ui.destroy(); window.close(); } };
}

test('SECURITY: a suggestion, its author, its reason and the page around it are only ever text', async () => {
  const rows = () => [row({ edits: [{ oldStr: HOSTILE, newStr: HOSTILE }], status: 'rejected', reason: HOSTILE }, { authorName: HOSTILE, body: HOSTILE }), row()];
  const v = await mount({
    rows, widgets: true, suggestions: { decide: true },
    client: { preview: async () => preview({ applies: false, status: 'stale', problem: HOSTILE, hunks: [{ before: HOSTILE, removed: HOSTILE, added: HOSTILE, after: HOSTILE }] }) },
  });
  v.ui.open(); await tick();
  assert.equal(v.shadow.querySelectorAll('img,script').length, 0);
  assert.equal((v.window as unknown as { pwned?: number }).pwned, undefined);
  assert.ok(v.card()!.querySelector('ins')!.textContent!.includes('<script>'), 'shown, not dropped');
  v.done();
});

test('hidden and direction-changing characters are spelled out in the diff', async () => {
  assert.equal(visibleText('a\u202eb\u200bc\u0007d\u{e0041}\ne'), 'a[U+202E]b[U+200B]c[U+0007]d[U+E0041]\ne');
  const v = await mount({ rows: () => [row({ edits: [{ oldStr: 'pay \u202eevil', newStr: 'pay' }] })] });
  assert.match(v.card()!.textContent!, /pay \[U\+202E\]evil/);
  v.done();
});

test('without the option there is a diff and no action, and nothing is asked of the server', async () => {
  for (const options of [{}, { client: null, suggestions: { propose: true, decide: true } }] as const) {
    const v = await mount(options); v.ui.open(); await tick();
    assert.equal(v.card()!.querySelector('del')!.textContent, 'ten');
    assert.equal(v.card()!.querySelectorAll('button').length, 0);
    assert.equal(v.shadow.querySelector('[part=suggest-composer]'), null);
    assert.deepEqual(v.calls, []);
    v.done();
  }
});

test('accept sends the version the diff was worked out against, says which version it becomes, and announces it', async () => {
  let accepted = 0;
  const v = await mount({ suggestions: { decide: true, onAccepted: () => { accepted++; } } });
  assert.deepEqual(v.calls, [] as unknown[][], 'no preview while the panel is closed');
  v.ui.open(); await tick();
  assert.match(v.card()!.textContent!, /Applies to v3 \(suggested against v2\)/);
  assert.deepEqual(Array.from(v.card()!.querySelectorAll('dt')).map((dt) => dt.textContent), ['Before', 'After']);
  await v.press('Accept as v4', v.card()!);
  assert.deepEqual(v.calls.find(([name]) => name === 'accept'), ['accept', ID, 3]);
  assert.equal(accepted, 1);
  assert.match(v.shadow.querySelector('[role=status]')!.textContent!, /accepted/);
  v.done();
});

test('a refused accept shows why and looks again; one that no longer applies cannot be accepted', async () => {
  let looks = 0;
  const v = await mount({ suggestions: { decide: true }, client: {
    accept: async () => { throw new Error('The artifact changed since you looked'); },
    preview: async () => (++looks === 1 ? preview() : preview({ status: 'stale', applies: false, problem: 'Edit 1 did not match' })),
  } });
  v.ui.open(); await tick(); await v.press('Accept as v4', v.card()!);
  assert.match(v.shadow.querySelector('.panel .error')!.textContent!, /changed since/);
  assert.match(v.card()!.textContent!, /Out of date.*Edit 1 did not match/);
  assert.equal(Array.from(v.card()!.querySelectorAll('button')).some((b) => /Accept/.test(b.textContent!)), false);
  v.done();
});

test('without a preview, Accept is not available', async () => {
  const v = await mount({ suggestions: { decide: true }, client: { preview: async () => { throw new Error('offline'); } } });
  v.ui.open(); await tick();
  const accept = Array.from(v.card()!.querySelectorAll('button')).find((b) => b.textContent === 'Accept')!;
  assert.equal(accept.disabled, true);
  assert.match(v.card()!.textContent!, /Could not check/);
  v.done();
});

test('reject asks for an optional reason, keeps what was typed through a refresh, and sends it', async () => {
  const v = await mount({ suggestions: { decide: true } });
  v.ui.open(); await tick(); await v.press('Reject', v.card()!);
  const field = () => v.card()!.querySelector('textarea')!;
  assert.equal(v.shadow.activeElement, field());
  v.type(field(), 'Too dear');
  await v.ui.refresh(); await tick();
  assert.equal(field().value, 'Too dear');
  assert.equal(v.shadow.activeElement, field());
  await v.press('Reject suggestion', v.card()!);
  assert.deepEqual(v.calls.find(([name]) => name === 'reject'), ['reject', ID, 'Too dear']);
  assert.equal(v.ui.hasDraft(), false);
  v.done();
});

test('your own suggestion offers Withdraw and never Accept', async () => {
  const v = await mount({ suggestions: { decide: true, isOwn: (comment) => comment.authorId === 'gail' } });
  v.ui.open(); await tick();
  assert.deepEqual(Array.from(v.card()!.querySelectorAll('button')).map((b) => b.textContent), ['Withdraw']);
  await v.press('Withdraw', v.card()!);
  assert.deepEqual(v.calls.at(-2), ['withdraw', ID]);
  v.done();
});

test('suggest an edit: the block\'s full words are loaded, unchanged text cannot be sent, and the change is', async () => {
  const v = await mount({ suggestions: { propose: true }, rows: () => [] });
  v.send('anchors', { anchors: [anchor] }); v.ui.startSelection();
  v.send('selected', { anchor, rect: { x: 10, y: 10, width: 100, height: 20 } });
  await v.press('Suggest edit');
  const form = v.shadow.querySelector<HTMLFormElement>('[part=suggest-composer]')!;
  const [text, why] = Array.from(form.querySelectorAll('textarea'));
  const send = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
  assert.deepEqual([form.hidden, text!.value, send.disabled], [false, 'The price is ten dollars & tax, in full', true]);
  assert.equal(v.ui.hasDraft(), false);
  v.type(text!, 'The price is twelve dollars & tax, in full'); v.type(why!, 'New rate');
  assert.deepEqual([send.disabled, v.ui.hasDraft()], [false, true]);
  form.dispatchEvent(new v.window.Event('submit', { cancelable: true })); await tick();
  assert.deepEqual(v.calls.at(-1), ['propose', { version: 3, anchorId: anchor.id, text: 'The price is twelve dollars & tax, in full', body: 'New rate' }]);
  assert.deepEqual([form.hidden, v.ui.hasDraft()], [true, false]);
  v.done();
});

test('suggest: a block that cannot be edited says so, and a failed send keeps the draft', async () => {
  const v = await mount({ suggestions: { propose: true }, rows: () => [], client: { block: async () => ({ text: '', editable: false, reason: 'Choose one paragraph' }) } });
  v.send('anchors', { anchors: [anchor] });
  v.ui.commentInline(anchor, { x: 1, y: 1, width: 1, height: 1 }); await v.press('Suggest edit');
  const form = v.shadow.querySelector<HTMLFormElement>('[part=suggest-composer]')!;
  assert.match(form.querySelector('.error')!.textContent!, /Choose one paragraph/);
  assert.equal(form.querySelector('textarea')!.disabled, true);
  form.dispatchEvent(new v.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(form.hidden, true);
  v.done();

  const f = await mount({ suggestions: { propose: true }, rows: () => [], client: { propose: async () => { throw new Error('That change runs across formatting'); } } });
  f.ui.commentInline(anchor, { x: 1, y: 1, width: 1, height: 1 }); await f.press('Suggest edit');
  const failing = f.shadow.querySelector<HTMLFormElement>('[part=suggest-composer]')!;
  f.type(failing.querySelector('textarea')!, 'Changed'); failing.dispatchEvent(new f.window.Event('submit', { cancelable: true })); await tick();
  assert.match(failing.querySelector('.error')!.textContent!, /across formatting/);
  assert.deepEqual([failing.hidden, failing.querySelector('textarea')!.value, f.ui.hasDraft()], [false, 'Changed', true]);
  f.done();
});

test('widgets: the marker says a suggestion is waiting, and its card has the same actions', async () => {
  const v = await mount({ suggestions: { decide: true }, widgets: true });
  const marker = v.shadow.querySelector('.marker')!;
  assert.match(marker.getAttribute('aria-label')!, /1 suggested edit waiting/);
  const card = v.shadow.querySelector('.wcard .suggestion')!;
  assert.ok(Array.from(card.querySelectorAll('button')).some((b) => b.textContent === 'Accept as v4'));
  v.done();
});

test('the kit\'s own client speaks the suggestion routes', async () => {
  const seen: [string, string, unknown][] = [];
  const client = createCommentClient({ artifactId: 'art_1', live: false, fetch: (async (url: string, init: RequestInit) => {
    seen.push([init.method!, url, init.body === undefined ? undefined : JSON.parse(init.body as string)]);
    return new Response('{}');
  }) as unknown as typeof fetch });
  const s = client.suggestions!;
  await s.block({ version: 2, anchorId: 'p:a:1' }); await s.propose({ version: 2, anchorId: 'p:a:1', text: 'T', body: 'B' }); await s.preview(ID);
  await s.accept(ID, 3); await s.reject(ID, null); await s.reject(ID, 'No'); await s.withdraw(ID);
  const at = '/api/artifacts/art_1/suggestions';
  assert.deepEqual(seen, [
    ['GET', `${at}/block?version=2&anchorId=p%3Aa%3A1`, undefined], ['POST', at, { baseVersion: 2, body: 'B', replace: { anchorId: 'p:a:1', text: 'T' } }],
    ['GET', `${at}/${ID}?against=current`, undefined], ['POST', `${at}/${ID}/accept`, { expectedVersion: 3 }],
    ['POST', `${at}/${ID}/reject`, {}], ['POST', `${at}/${ID}/reject`, { reason: 'No' }], ['POST', `${at}/${ID}/withdraw`, {}],
  ]);
});
