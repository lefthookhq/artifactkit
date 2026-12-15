/**
 * ADR 0010: the declared origin of a comment. Domain validation, the thread aggregate, the application
 * events, the anchor-key helper, and a round trip through every comment store.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateOrigin, readOrigin, ORIGIN_LIMITS } from '../src/domain/comment/origin.ts';
import { CommentThread, asThreadId, normalizeThread, type ThreadState } from '../src/domain/comment/thread.ts';
import { anchorIdForKey, contentAnchorId, extractAnchorKeys, findQuoteAnchor } from '../src/domain/anchor/keys.ts';
import { commentAnchorId } from '../src/browser/component-bridge.ts';
import { listThreads, openThread, replyToThread, resolveCommentTarget } from '../src/application/comments.ts';
import { publishArtifact, updateArtifact, type Deps } from '../src/application/artifacts.ts';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { createFsAdapter } from '../src/adapters/fs/index.ts';
import { createKvAdapter } from '../src/adapters/cloudflare/kv.ts';
import { createPostgresAdapter } from '../src/adapters/postgres/index.ts';
import { createSupabaseAdapter } from '../src/adapters/supabase/index.ts';
import { nodeRuntime } from '../src/adapters/runtime/node.ts';
import type { CommentStore } from '../src/ports/index.ts';
import { fakeKv, freshPglite, freshSupabaseDb, memoryHarness, PAGE } from './helpers.ts';

// Built from code points so the file holds no invisible characters.
const [RLO, LRI, ZWSP, LS, NUL, NEL] = [0x202e, 0x2066, 0x200b, 0x2028, 0x0, 0x85].map((c) => String.fromCodePoint(c));

const ORIGIN = { kind: 'agent', agent: 'Claude Fable 5.2', client: 'Claude Code', session: 'sess_01.abc:9-x', context: 'Reviewing the Q3 plan.' } as const;

// ── validation ────────────────────────────────────────────────────────────────

test('a valid origin is carried exactly, and absent optional fields stay absent', () => {
  assert.deepEqual(validateOrigin(ORIGIN), ORIGIN);
  assert.deepEqual(validateOrigin({ kind: 'agent', agent: 'Claude' }), { kind: 'agent', agent: 'Claude' });
  assert.equal(validateOrigin(null), null);
  assert.equal(validateOrigin(undefined), null);
  assert.ok(Object.isFrozen(validateOrigin(ORIGIN)));
});

test('surrounding whitespace is trimmed, never anything else', () => {
  assert.equal(validateOrigin({ kind: 'agent', agent: '  Claude  ' })?.agent, 'Claude');
});

test('origins that break a bound are rejected, not truncated', () => {
  const bad: [string, unknown][] = [
    ['not an object', 'agent'],
    ['an array', []],
    ['wrong kind', { kind: 'human', agent: 'x' }],
    ['no kind', { agent: 'x' }],
    ['no agent', { kind: 'agent' }],
    ['empty agent', { kind: 'agent', agent: '   ' }],
    ['agent over 64', { kind: 'agent', agent: 'a'.repeat(ORIGIN_LIMITS.agent + 1) }],
    ['client over 64', { kind: 'agent', agent: 'x', client: 'c'.repeat(65) }],
    ['empty client', { kind: 'agent', agent: 'x', client: '' }],
    ['session over 128', { kind: 'agent', agent: 'x', session: 's'.repeat(129) }],
    ['session with a space', { kind: 'agent', agent: 'x', session: 'has space' }],
    ['session with a slash', { kind: 'agent', agent: 'x', session: 'a/b' }],
    ['session with markup', { kind: 'agent', agent: 'x', session: '<b>' }],
    ['context over 500', { kind: 'agent', agent: 'x', context: 'c'.repeat(501) }],
    ['non-string field', { kind: 'agent', agent: 42 }],
    ['unknown field', { kind: 'agent', agent: 'x', proof: 'sig' }],
    ['a newline', { kind: 'agent', agent: 'Cla\nude' }],
    ['a NUL', { kind: 'agent', agent: `Cla${NUL}ude` }],
    ['a tab in context', { kind: 'agent', agent: 'x', context: 'a\tb' }],
    ['a C1 control', { kind: 'agent', agent: 'x', context: `a${NEL}b` }],
    ['a bidi override', { kind: 'agent', agent: 'x', context: `ok ${RLO}gnp.exe` }],
    ['a bidi isolate', { kind: 'agent', agent: 'x', client: `${LRI}hidden` }],
    ['a zero-width space', { kind: 'agent', agent: `Cla${ZWSP}ude` }],
    ['a line separator', { kind: 'agent', agent: 'x', context: `a${LS}b` }],
  ];
  for (const [label, value] of bad) {
    assert.throws(() => validateOrigin(value), (e: { code?: string }) => e.code === 'invalid', label);
  }
  // Exactly at the bound is fine; the bound counts characters, not UTF-16 units.
  assert.ok(validateOrigin({ kind: 'agent', agent: 'a'.repeat(64), session: 's'.repeat(128), context: 'c'.repeat(500) }));
  assert.ok(validateOrigin({ kind: 'agent', agent: '😀'.repeat(64) }));
});

test('HTML in a text field is accepted as inert text: no sanitising, no rewriting', () => {
  const origin = validateOrigin({ kind: 'agent', agent: '<img src=x onerror=alert(1)>', context: '<script>1</script> & "quotes"' });
  assert.equal(origin?.agent, '<img src=x onerror=alert(1)>');
  assert.equal(origin?.context, '<script>1</script> & "quotes"');
});

test('readOrigin is lenient on read: a malformed stored origin reads as human, JSON text is parsed', () => {
  assert.equal(readOrigin(undefined), null);
  assert.equal(readOrigin({ kind: 'agent', agent: 'x'.repeat(200) }), null);
  assert.equal(readOrigin('not json'), null);
  assert.deepEqual(readOrigin(JSON.stringify(ORIGIN)), ORIGIN);
});

// ── the aggregate ─────────────────────────────────────────────────────────────

const anchor = { anchorId: null, anchorText: null, version: 1 };
const now = new Date('2026-01-01T00:00:00Z');

test('open and reply carry origin; a human comment has null', () => {
  const thread = CommentThread.open({
    id: asThreadId('thr_aaaaaaaaaaaaaaaa'), artifactId: 'art_1', anchor, now,
    comment: { authorId: 'u1', authorName: 'Claude for Sean', body: 'Note', origin: ORIGIN },
  });
  assert.deepEqual(thread.state.comments[0]?.origin, ORIGIN);
  const human = thread.reply({ authorId: 'u1', authorName: 'Sean', body: 'Thanks', now });
  assert.equal(human.origin, null);
  const agent = thread.reply({ authorId: 'u1', authorName: 'Claude for Sean', body: 'Fixed', origin: ORIGIN, now });
  assert.deepEqual(agent.origin, ORIGIN);
});

test('an invalid origin refuses the whole comment', () => {
  assert.throws(() => CommentThread.open({
    id: asThreadId('thr_aaaaaaaaaaaaaaaa'), artifactId: 'art_1', anchor, now,
    comment: { authorId: 'u1', authorName: 'n', body: 'b', origin: { kind: 'agent', agent: '' } as never },
  }), (e: { code?: string }) => e.code === 'invalid');
});

test('comments stored before origins existed read as null, through rehydrate and normalizeThread', () => {
  const legacy = {
    id: asThreadId('thr_bbbbbbbbbbbbbbbb'), artifactId: 'art_1', anchor, status: 'open',
    comments: [{ id: 'c1', authorId: 'u', authorName: 'Ann', body: 'old', createdAt: now.toISOString() }],
    createdAt: now.toISOString(), resolvedAt: null,
  } as unknown as ThreadState;
  assert.equal(normalizeThread(legacy).comments[0]?.origin, null);
  assert.equal(CommentThread.rehydrate(legacy).state.comments[0]?.origin, null);
  const modern = CommentThread.rehydrate({ ...legacy, comments: [{ ...legacy.comments[0]!, origin: ORIGIN }] });
  assert.deepEqual(modern.state.comments[0]?.origin, ORIGIN);
  assert.equal(normalizeThread(modern.state), modern.state, 'nothing to fill in: the same object back');
});

// ── application ───────────────────────────────────────────────────────────────

test('events carry via: agent only when an origin is present', async () => {
  const { deps, events } = await memoryHarness();
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'sean' });
  const base = { artifactId: meta.id, anchorId: null, anchorText: null, version: 1, authorId: 'sean' };

  const human = await openThread(deps, { ...base, authorName: 'Sean', body: 'human' });
  const agent = await openThread(deps, { ...base, authorName: 'Claude for Sean', body: 'agent', origin: ORIGIN });
  await replyToThread(deps, { threadId: human.id, authorId: 'sean', authorName: 'Sean', body: 'reply' });
  await replyToThread(deps, { threadId: human.id, authorId: 'sean', authorName: 'Claude for Sean', body: 'agent reply', origin: ORIGIN });

  const comment = events.seen.filter((e) => e.type.startsWith('comment.'));
  assert.deepEqual(comment.map((e) => [e.type, 'via' in e ? e.via : undefined]), [
    ['comment.thread.created', undefined],
    ['comment.thread.created', 'agent'],
    ['comment.created', undefined],
    ['comment.created', 'agent'],
  ]);
  const views = await listThreads(deps, { artifactId: meta.id });
  assert.deepEqual(views.find((v) => v.thread.id === agent.id)?.thread.comments[0]?.origin, ORIGIN);
  assert.equal(views.find((v) => v.thread.id === human.id)?.thread.comments[0]?.origin, null);
});

// ── anchor keys ───────────────────────────────────────────────────────────────

const KEYED = `<!doctype html><html><head><title>Plan</title>
<!-- <div data-artifact-key="in-comment"> -->
<script>const s = '<div data-artifact-key="in-script">';</script></head>
<body>
<h1 data-artifact-key="title">Plan</h1>
<section data-artifact-key='pricing' class="x"><p>Pricing is simple.</p><p>Pricing is simple.</p></section>
<div title=' data-artifact-key="spoofed"' data-artifact-key=unquoted>Unquoted</div>
<textarea><div data-artifact-key="in-textarea"></div></textarea>
<div data-artifact-key="title">duplicate key</div>
<div data-artifact-key="a&amp;b">entity</div>
<ul><li>First item</li><li>Second &amp; third item</li></ul>
</body></html>`;

test('anchor keys are read from real attributes only, in order, deduplicated', () => {
  assert.deepEqual(extractAnchorKeys(KEYED).map((k) => k.key), ['title', 'pricing', 'unquoted', 'a&b']);
  assert.deepEqual(extractAnchorKeys(KEYED).map((k) => k.kind), ['h1', 'section', 'div', 'div']);
  assert.deepEqual(extractAnchorKeys('<p>none</p>'), []);
});

test('ids match the in-page bridge, so a thread opened here binds to the element a person would pick', () => {
  for (const [kind, text, ordinal] of [['h2', 'Launch plan', 1], ['li', 'Second & third item', 2], ['p', 'é 😀 text', 1]] as const) {
    assert.equal(contentAnchorId(kind, text, ordinal), commentAnchorId(kind, text, ordinal));
  }
  assert.equal(anchorIdForKey('section', 'pricing'), commentAnchorId('section', 'ignored', 1, 'pricing'));
  assert.equal(anchorIdForKey('div', 'a b/c'), commentAnchorId('div', 'ignored', 1, 'a b/c'));
});

test('a quote finds its text block, with the bridge ordinal for repeated text', () => {
  assert.deepEqual(findQuoteAnchor(KEYED, 'Second & third'), { anchorId: contentAnchorId('li', 'Second & third item', 1), kind: 'li' });
  // The two identical paragraphs are distinct anchors by ordinal; the first match wins.
  assert.equal(findQuoteAnchor(KEYED, 'pricing  is   simple')?.anchorId, contentAnchorId('p', 'Pricing is simple.', 1));
  assert.equal(findQuoteAnchor(KEYED, 'text that is nowhere'), null);
  assert.equal(findQuoteAnchor(KEYED, '   '), null);
});

async function artifactWith(html: string) {
  const harness = await memoryHarness();
  const { meta } = await publishArtifact(harness.deps, { title: 'Keyed', html, owner: 'sean' });
  return { ...harness, id: meta.id };
}

test('resolveCommentTarget: key, quote, neither, and a version that defaults to the latest', async () => {
  const { deps, id } = await artifactWith(KEYED);
  assert.deepEqual(await resolveCommentTarget(deps, { artifactId: id, anchorKey: 'pricing' }), {
    version: 1, anchorId: anchorIdForKey('section', 'pricing'), anchorText: null, anchoredBy: 'key',
  });
  assert.equal((await resolveCommentTarget(deps, { artifactId: id, anchorKey: 'pricing', quote: 'Pricing is simple.' })).anchorText, 'Pricing is simple.');
  const quoted = await resolveCommentTarget(deps, { artifactId: id, quote: 'First item' });
  assert.equal(quoted.anchoredBy, 'quote');
  assert.equal(quoted.anchorId, contentAnchorId('li', 'First item', 1));
  const unmatched = await resolveCommentTarget(deps, { artifactId: id, quote: 'not on the page' });
  assert.equal(unmatched.anchoredBy, 'quote_unmatched');
  assert.match(unmatched.anchorId!, /^text:[a-z0-9]+:1$/);
  assert.deepEqual(await resolveCommentTarget(deps, { artifactId: id }), { version: 1, anchorId: null, anchorText: null, anchoredBy: 'document' });

  await updateArtifact(deps, { id, by: 'sean', expectedVersion: 1, html: '<!doctype html><html><body><h1 data-artifact-key="only-v2">Two</h1></body></html>' });
  assert.equal((await resolveCommentTarget(deps, { artifactId: id, anchorKey: 'only-v2' })).version, 2, 'latest by default');
  await assert.rejects(() => resolveCommentTarget(deps, { artifactId: id, version: 1, anchorKey: 'only-v2' }), (e: { code?: string }) => e.code === 'anchor_not_found');
  assert.equal((await resolveCommentTarget(deps, { artifactId: id, version: 1, anchorKey: 'pricing' })).version, 1);
});

test('an unknown key is anchor_not_found with the keys that exist, capped', async () => {
  const many = '<!doctype html><html><body>' + Array.from({ length: 40 }, (_, i) => `<p data-artifact-key="k${i}">Item ${i}</p>`).join('') + '</body></html>';
  const { deps, id } = await artifactWith(many);
  await assert.rejects(
    () => resolveCommentTarget(deps, { artifactId: id, anchorKey: 'guess' }),
    (e: { code?: string; detail?: { existingKeys: string[]; totalKeys: number } }) => {
      assert.equal(e.code, 'anchor_not_found');
      assert.equal(e.detail?.existingKeys.length, 25);
      assert.equal(e.detail?.existingKeys[0], 'k0');
      assert.equal(e.detail?.totalKeys, 40);
      return true;
    },
  );
});

test('resolveCommentTarget refuses a missing artifact, a missing version and an over-long quote', async () => {
  const { deps, id } = await artifactWith(KEYED);
  await assert.rejects(() => resolveCommentTarget(deps, { artifactId: 'art_0000000000000000' }), (e: { code?: string }) => e.code === 'not_found');
  await assert.rejects(() => resolveCommentTarget(deps, { artifactId: id, version: 9 }), (e: { code?: string }) => e.code === 'not_found');
  await assert.rejects(() => resolveCommentTarget(deps, { artifactId: id, quote: 'q'.repeat(161) }), (e: { code?: string }) => e.code === 'invalid');
  await assert.rejects(() => resolveCommentTarget(deps, { artifactId: id, quote: '  ' }), (e: { code?: string }) => e.code === 'invalid');
});

// ── every comment store round-trips origin ────────────────────────────────────

const stores: [string, () => Promise<CommentStore>][] = [
  ['memory', async () => createMemoryAdapter().comments],
  ['fs', async () => createFsAdapter(await mkdtemp(join(tmpdir(), 'artifactkit-origin-'))).comments],
  ['kv', async () => createKvAdapter(fakeKv()).comments],
  ['postgres (pglite)', async () => createPostgresAdapter((await freshPglite()).pool).comments],
  ['supabase (pglite)', async () => createSupabaseAdapter((await freshSupabaseDb()).client).comments],
];

for (const [name, make] of stores) {
  test(`${name}: origin round-trips unchanged and a comment without one reads null`, async () => {
    const comments = await make();
    const id = asThreadId('thr_cccccccccccccccc');
    const thread = CommentThread.open({
      id, artifactId: 'art_origin', anchor: { anchorId: 'h1:key:title:1', anchorText: 'Plan', version: 1 }, now,
      comment: { authorId: 'sean', authorName: 'Claude Fable 5.2 for Sean', body: 'Agent note', origin: ORIGIN },
    });
    thread.reply({ authorId: 'sean', authorName: 'Sean', body: 'Human reply', now: new Date('2026-01-01T00:01:00Z') });
    thread.reply({
      authorId: 'sean', authorName: 'Claude for Sean', body: 'Minimal origin', now: new Date('2026-01-01T00:02:00Z'),
      origin: { kind: 'agent', agent: '<b>bold</b>' },
    });
    await comments.putThread(thread.state);
    const read = await comments.getThread(id);
    assert.deepEqual(read?.comments.map((c) => c.origin), [ORIGIN, null, { kind: 'agent', agent: '<b>bold</b>' }]);
    const listed = await comments.listThreads('art_origin');
    assert.deepEqual(listed[0]?.comments.map((c) => c.origin), [ORIGIN, null, { kind: 'agent', agent: '<b>bold</b>' }]);
    // Replaying a write is idempotent and never rewrites an origin.
    await comments.putThread(thread.state);
    assert.deepEqual((await comments.getThread(id))?.comments.map((c) => c.origin), [ORIGIN, null, { kind: 'agent', agent: '<b>bold</b>' }]);
  });
}

test('postgres: rows written before the origin column existed read as null', async () => {
  const { pool, db } = await freshPglite();
  const comments = createPostgresAdapter(pool).comments;
  await db.exec(`insert into comment_thread (id, artifact_id, version, status, created_at) values ('thr_dddddddddddddddd','art_old',1,'open','2026-01-01T00:00:00Z');
    insert into comment (id, thread_id, author_id, author_name, body, created_at) values ('thr_dddddddddddddddd_c1','thr_dddddddddddddddd','u','Ann','old','2026-01-01T00:00:00Z')`);
  assert.equal((await comments.getThread(asThreadId('thr_dddddddddddddddd')))?.comments[0]?.origin, null);
});

test('the adapters do not widen what a hosted Deps needs: origin works through plain deps', async () => {
  const adapter = createMemoryAdapter();
  const deps: Deps = { store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, runtime: nodeRuntime({ secret: 'test-secret-value-0123456789' }) };
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'sean' });
  const thread = await openThread(deps, { artifactId: meta.id, anchorId: null, anchorText: null, version: 1, authorId: 'sean', authorName: 'n', body: 'b', origin: ORIGIN });
  assert.deepEqual(thread.comments[0]?.origin, ORIGIN);
});
