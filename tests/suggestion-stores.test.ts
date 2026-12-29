/** Every comment store keeps a suggestion and its outcome, or refuses it. None drops the patch and says it saved. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresAdapter } from '../src/adapters/postgres/index.ts';
import { createSupabaseAdapter } from '../src/adapters/supabase/index.ts';
import { createHttpCommentStore } from '../src/adapters/http/comments.ts';
import type { Deps } from '../src/application/artifacts.ts';
import { acceptSuggestion, proposeSuggestion, rejectSuggestion } from '../src/application/suggestions.ts';
import { suggestionOf } from '../src/domain/comment/suggestion.ts';
import { CommentThread, asThreadId, type ThreadState } from '../src/domain/comment/thread.ts';
import { DomainError } from '../src/domain/errors.ts';
import type { CommentStore } from '../src/ports/index.ts';
import { EDIT, owner, staffEditor, suggestionWorld } from './suggestion-harness.ts';
import { TEST_SCHEMA, freshPglite, freshSupabaseDb, fsHarness, kvHarness, memoryHarness, pgliteHarness, supabaseHarness } from './helpers.ts';

/** The one database each helper hands out for this file. Calling the helper again would empty it. */
const livePg = await freshPglite();
const liveSupabase = await freshSupabaseDb();

const pg = async (schema?: string): Promise<Deps> => {
  const { deps } = await pgliteHarness(schema);
  const { pool } = await freshPglite(schema);
  const a = createPostgresAdapter(pool, { keepsSuggestions: true, ...(schema ? { schema } : {}) });
  return { ...deps, store: a.store, bodies: a.bodies, comments: a.comments };
};
const supabase = async (): Promise<Deps> => {
  const { deps } = await supabaseHarness();
  const { client } = await freshSupabaseDb();
  const a = createSupabaseAdapter(client, { keepsSuggestions: true });
  return { ...deps, store: a.store, bodies: a.bodies, comments: a.comments };
};
const stores: [string, () => Promise<Deps>][] = [
  ['memory', async () => (await memoryHarness()).deps],
  ['fs', async () => (await fsHarness()).deps],
  ['cloudflare-kv', async () => (await kvHarness()).deps],
  ['postgres (pglite)', () => pg()],
  ['postgres (pglite, own schema)', () => pg(TEST_SCHEMA)],
  ['supabase (pglite)', supabase],
];

const at = new Date('2026-01-01T00:00:00.000Z');
const plain = { authorId: 'g', authorName: 'Gail', body: 'Why' };
function pendingThread(artifactId: string): CommentThread {
  return CommentThread.open({
    id: asThreadId('thr_aaaaaaaaaaaaaaaa'), artifactId, anchor: { anchorId: null, anchorText: null, version: 1 }, now: at,
    comment: { ...plain, suggestion: { baseVersion: 1, edits: [EDIT] } },
  });
}
const status = (state: ThreadState | null) => suggestionOf(state!.comments[0]!)?.status;
const refuses = (code: string, match: RegExp) => (error: unknown) => error instanceof DomainError && error.code === code && match.test(error.message);

for (const [name, make] of stores) {
  test(`[${name}] a suggestion survives the store, and accepting it is recorded`, async () => {
    const w = await suggestionWorld({ base: await make(), policy: { authorize: async ({ principal }) => principal.id === staffEditor.id }, suggestions: {} });
    const ask = { artifactId: w.id, principal: staffEditor, baseVersion: 1, edits: [EDIT] };
    const first = await proposeSuggestion(w.deps, { ...ask, body: 'One' });
    const second = await proposeSuggestion(w.deps, { ...ask, body: 'Two', threadId: first.thread.id });
    const read = (await w.deps.comments.getThread(first.thread.id))!;
    assert.deepEqual(suggestionOf(read.comments[0]!), suggestionOf(first.thread.comments[0]!));
    assert.deepEqual((await w.deps.comments.listThreads(w.id as never))[0], read);

    await rejectSuggestion(w.deps, { artifactId: w.id, suggestionId: second.suggestion.id, principal: owner, reason: 'Once is enough' });
    const { meta } = await acceptSuggestion(w.deps, { artifactId: w.id, suggestionId: first.suggestion.id, principal: owner, expectedVersion: 1 });
    assert.equal(meta.version, 2);
    const done = (await w.deps.comments.getThread(first.thread.id))!;
    assert.equal(done.status, 'resolved');
    assert.deepEqual(done.comments.map((c) => suggestionOf(c)?.status), ['accepted', 'rejected', undefined]);
    assert.deepEqual([suggestionOf(done.comments[0]!)!.resultVersion, suggestionOf(done.comments[1]!)!.reason], [2, 'Once is enough']);
  });
}

for (const [name, make, plainStore] of [
  ['postgres', () => pg(), async () => createPostgresAdapter(livePg.pool).comments],
  ['supabase', supabase, async () => createSupabaseAdapter(liveSupabase.client).comments],
] as [string, () => Promise<Deps>, () => Promise<CommentStore>][]) {
  test(`[${name}] the first decision wins in the database, and an adapter without the option neither erases nor accepts one`, async () => {
    const w = await suggestionWorld({ base: await make(), suggestions: {} });
    const { comments } = w.deps;
    const a = pendingThread(w.id);
    await comments.putThread(a.state);
    const b = CommentThread.rehydrate(a.state);
    a.decide({ suggestionId: 'sug_aaaaaaaaaaaaaaaa_1', decision: { status: 'withdrawn', by: 'g' }, now: at });

    // A build that predates suggestions (or has them off) reads the thread, replies, and writes it back.
    const older = await plainStore();
    assert.equal(older.keepsSuggestions, undefined);
    const seen = (await older.getThread(a.id))!;
    assert.equal('suggestion' in seen.comments[0]!, false);
    const reply = CommentThread.rehydrate(seen);
    reply.reply({ ...plain, now: at });
    await older.putThread(reply.state);
    assert.equal(status(await comments.getThread(a.id)), 'pending');
    await assert.rejects(older.putThread(pendingThread(w.id).state), refuses('unsupported', /keepsSuggestions/));

    await comments.putThread(a.state);
    b.decide({ suggestionId: 'sug_aaaaaaaaaaaaaaaa_1', decision: { status: 'accepted', by: 'alex', resultVersion: 2 }, now: at });
    await comments.putThread(b.state);
    assert.equal(status(await comments.getThread(a.id)), 'withdrawn');
  });
}

test('[supabase] an older schema is refused before the write, and works once the schema is run again', async () => {
  const w = await suggestionWorld({ base: await supabase(), suggestions: {} });
  const { client, db } = liveSupabase;
  await db.exec('drop function public.artifactkit_keeps_suggestions()');
  const { comments, schema } = createSupabaseAdapter(client, { keepsSuggestions: true });
  await assert.rejects(comments.putThread(pendingThread(w.id).state), refuses('unsupported', /SUPABASE_SCHEMA_SQL/));
  assert.deepEqual(await comments.listThreads(w.id as never), []);
  const ordinary = CommentThread.open({ id: asThreadId('thr_bbbbbbbbbbbbbbbb'), artifactId: w.id, anchor: { anchorId: null, anchorText: null, version: 1 }, comment: plain, now: at });
  await comments.putThread(ordinary.state);
  await db.exec(schema);
  await comments.putThread(pendingThread(w.id).state);
  assert.equal(status(await comments.getThread(asThreadId('thr_aaaaaaaaaaaaaaaa'))), 'pending');
});

test('[supabase] only the service role may ask', async () => {
  for (const role of ['anon', 'authenticated']) {
    const { error } = await liveSupabase.asRole(role).rpc('artifactkit_keeps_suggestions');
    assert.match(error!.message, /permission denied/);
  }
});

test('[postgres] the schema can run twice, and before or after the first suggestion', async () => {
  const w = await suggestionWorld({ base: await pg(), suggestions: {} });
  await w.deps.comments.putThread(pendingThread(w.id).state);
  await livePg.db.exec(createPostgresAdapter(livePg.pool).schema);
  assert.equal(status(await w.deps.comments.getThread(asThreadId('thr_aaaaaaaaaaaaaaaa'))), 'pending');
});

test('[http] the remote comment store refuses a suggestion instead of posting its reason as an ordinary comment', async () => {
  const calls: string[] = [];
  const store = createHttpCommentStore({
    baseUrl: 'https://owner.example.com', headers: async () => ({}),
    fetch: (async (url: string, init?: { method?: string }) => { calls.push(init?.method ?? 'GET'); return new Response(JSON.stringify({ threads: [] }), { headers: { 'content-type': 'application/json' } }); }) as unknown as typeof fetch,
  } as never);
  assert.equal(store.keepsSuggestions, undefined);
  await assert.rejects(store.putThread(pendingThread('art_0000000000000000').state), refuses('unsupported', /HTTP comment store/));
  assert.equal(calls.some((method) => method !== 'GET'), false);
});
