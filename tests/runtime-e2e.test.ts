/**
 * ACCEPTANCE (ADR 0005, order of work step 2): a page written for Claude's runtime runs here.
 *
 * The calls below are the ones the Application Queue page makes, found by grepping the real page:
 *   claude.use('user'); user.can('data.write'); claude.use('db');
 *   db.doc('roles/<key>').set(doc) / .delete();
 *   db.collection('roles').onSnapshot(snap => snap.docs[i].id / .data(), errCb);   (and 'contacts')
 * The page itself is personal data and is not in this repo; its calls are reproduced verbatim in shape.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { publishArtifact, shareArtifact } from '../src/application/artifacts.ts';
import { PAGE_HTML, flush, openAs, runtimeDeps } from './runtime-harness.ts';

const grant = (env: ReturnType<typeof runtimeDeps>, id: string, subject: { kind: 'principal'; id: string } | { kind: 'link' }, level: 'view' | 'interact' | 'admin') =>
  env.adapter.grants.put({ artifactId: id, subject, level, createdAt: 't', createdBy: 'u_sean' });

async function queue() {
  const env = runtimeDeps();
  const { meta } = await publishArtifact(env.deps, {
    title: 'Application queue',
    html: PAGE_HTML,
    owner: 'u_sean',
    capabilities: { user: {}, db: {} },
  });
  await grant(env, meta.id, { kind: 'principal', id: 'u_contrib' }, 'interact');
  await grant(env, meta.id, { kind: 'principal', id: 'u_view' }, 'view');
  return { env, id: meta.id };
}

/** The page's own key function, copied: a slug up to 120 characters. */
const keyOf = (r: { company: string; title: string }) => (r.company + '-' + r.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 120);

describe('the Application Queue page, end to end', () => {
  it('claude.use resolves frozen namespaces for what is declared, and null for everything else', async () => {
    const { env, id } = await queue();
    const page = await openAs(env, id, { token: 'tok_contrib' });
    const user = await page.claude.use('user');
    const db = await page.claude.use('db');
    assert.ok(user && db);
    assert.equal(Object.isFrozen(user), true);
    assert.equal(Object.isFrozen(db), true);
    assert.equal(page.claude.use('db'), page.claude.use('db'), 'a served capability is memoised: the same promise object');
    assert.equal(await page.claude.use('nonsense'), null);
    assert.equal(await page.claude.use('dictation'), null, 'a planned capability is simply absent');
    assert.equal(await page.claude.use('comments'), null, 'not declared');
    assert.equal(await page.claude.use('artifact'), null, 'not declared');
    assert.equal(Object.isFrozen(page.claude), true);
    assert.throws(() => {
      'use strict';
      (page.claude as unknown as { use: unknown }).use = () => null;
    });
    page.close();
  });

  it('user.can("data.write") follows the viewer\'s level', async () => {
    const { env, id } = await queue();
    const answers: Record<string, unknown> = {};
    for (const [who, token] of [['owner', 'tok_sean'], ['contributor', 'tok_contrib'], ['viewer', 'tok_view']] as const) {
      const page = await openAs(env, id, { token });
      const user = await page.claude.use('user');
      answers[who] = await user.can('data.write');
      page.close();
    }
    assert.deepEqual(answers, { owner: true, contributor: true, viewer: false });
  });

  it('a contributor marks a role Applied: set() then onSnapshot delivers it, with id and data()', async () => {
    const { env, id } = await queue();
    const page = await openAs(env, id, { token: 'tok_contrib' });
    const user = await page.claude.use('user');
    const db = await page.claude.use('db');
    assert.equal(await user.can('data.write'), true);

    const snaps: { ids: string[]; data: unknown[] }[] = [];
    const errors: unknown[] = [];
    const stop = db.collection('roles').onSnapshot(
      (snap: any) => snaps.push({ ids: snap.docs.map((d: any) => d.id), data: snap.docs.map((d: any) => d.data()) }),
      (e: unknown) => errors.push(e),
    );
    await flush();
    assert.deepEqual(snaps.at(-1), { ids: [], data: [] }, 'the first snapshot arrives soon after registration, empty');

    const role = { company: 'Acme Corporation', title: 'Senior Product Manager, Developer Platform (Integrations and Automation)' };
    const key = keyOf(role);
    assert.ok(key.length > 60 && key.length <= 120);
    const doc = { company: role.company, title: role.title, row: 41, status: 'applied', date: '2026-12-03', updatedAt: new Date().toISOString() };
    await db.doc('roles/' + key).set(doc);

    await page.activity.tick();
    await flush();
    assert.equal(errors.length, 0);
    assert.deepEqual(snaps.at(-1)?.ids, [key]);
    assert.deepEqual(snaps.at(-1)?.data, [doc]);

    // The chip counts the page makes: next[d.id] = d.data()
    const next: Record<string, unknown> = {};
    const last = await db.collection('roles').get();
    last.docs.forEach((d: any) => (next[d.id] = d.data()));
    assert.deepEqual(next[key], doc);

    // "Open" again: the page deletes the doc.
    await db.doc('roles/' + key).delete();
    await page.activity.tick();
    await flush();
    assert.deepEqual(snaps.at(-1)?.ids, []);

    stop();
    const count = snaps.length;
    await db.doc('roles/other').set({ status: 'rejected' });
    await page.activity.tick();
    await flush();
    assert.equal(snaps.length, count, 'after unsubscribe the callback never fires again');
    page.close();
  });

  it('a second viewer sees the first one\'s write live, and a view-only viewer is refused writes', async () => {
    const { env, id } = await queue();
    const writer = await openAs(env, id, { token: 'tok_contrib' });
    const reader = await openAs(env, id, { token: 'tok_view' });
    const wdb = await writer.claude.use('db');
    const rdb = await reader.claude.use('db');
    assert.ok(rdb, 'a viewer can run db: reads are allowed');

    const seen: string[][] = [];
    rdb.collection('contacts').onSnapshot((snap: any) => seen.push(snap.docs.map((d: any) => d.id)));
    await flush();
    await wdb.doc('contacts/c-1').set({ name: 'A Contact', status: 'sent' });
    await reader.activity.tick();
    await flush();
    assert.deepEqual(seen.at(-1), ['c-1']);

    // The viewer's write is refused the same way as a sibling's private subtree: invalid_argument.
    await assert.rejects(rdb.doc('contacts/c-2').set({ status: 'sent' }), (e: { code?: string }) => e.code === 'invalid_argument');
    await assert.rejects(rdb.doc('contacts/c-1').delete(), (e: { code?: string }) => e.code === 'invalid_argument');
    await assert.rejects(rdb.doc('contacts/c-1').update({ status: 'x' }), (e: { code?: string }) => e.code === 'invalid_argument');
    assert.equal((await rdb.doc('contacts/c-1').get()).exists, true, 'and nothing changed');
    writer.close();
    reader.close();
  });

  it('a page can degrade: an anonymous share-link visitor gets user but a null db', async () => {
    const { env, id } = await queue();
    const { token } = await shareArtifact(env.deps, { id, by: 'u_sean' });
    const page = await openAs(env, id, { shareToken: token });
    const user = await page.claude.use('user');
    assert.ok(user, 'user needs no declaration and no principal');
    assert.equal(await user.isOwner(), false);
    assert.equal(await user.id(), null);
    assert.equal(await user.can('data.write'), null, 'null: the platform said nothing about this viewer');
    assert.equal(await page.claude.use('db'), null);
    page.close();
  });

  it('an outsider with no grant and no link has no access at all: nothing resolves', async () => {
    const { env, id } = await queue();
    const page = await openAs(env, id, { token: 'tok_guest' });
    assert.equal(await page.claude.use('user'), null);
    assert.equal(await page.claude.use('db'), null);
    page.close();
  });

  it('per-viewer data/users/<id> is private even from the owner, and `me` resolves to the caller', async () => {
    const { env, id } = await queue();
    const casey = await openAs(env, id, { token: 'tok_contrib' });
    const owner = await openAs(env, id, { token: 'tok_sean' });
    const cdb = await casey.claude.use('db');
    const odb = await owner.claude.use('db');
    const cuser = await casey.claude.use('user');
    const myId = await cuser.id();
    assert.equal(myId, 'u_contrib');
    await cdb.doc('data/users/' + myId + '/profile').set({ theme: 'dark' });
    assert.deepEqual((await cdb.doc('data/users/me/profile').get()).data(), { theme: 'dark' }, 'me resolves to the caller');
    const seenByOwner = await odb.doc('data/users/u_contrib/profile').get();
    assert.equal(seenByOwner.exists, false, 'private even from the owner, and indistinguishable from absent');
    await assert.rejects(odb.doc('data/users/u_contrib/profile').set({ theme: 'light' }), (e: { code?: string }) => e.code === 'invalid_argument');
    casey.close();
    owner.close();
  });

  it('db path errors throw synchronously as TypeError, like Claude\'s builders', async () => {
    const { env, id } = await queue();
    const page = await openAs(env, id, { token: 'tok_contrib' });
    const db = await page.claude.use('db');
    assert.throws(() => db.doc('roles'), TypeError);
    assert.throws(() => db.collection('roles/r1'), TypeError);
    assert.throws(() => db.doc('roles/a b'), /letters, digits/);
    page.close();
  });

  it('window.storage still works as an alias over the same channel', async () => {
    const { env, id } = await queue();
    const page = await openAs(env, id, { token: 'tok_contrib' });
    await page.compat.storage.set('quiz:state', '{"q":1}');
    assert.equal((await page.compat.storage.get('quiz:state'))?.value, '{"q":1}');
    assert.deepEqual((await page.compat.storage.list('quiz:')).map((k) => k.key), ['quiz:state']);
    assert.equal((page.view as unknown as { storage: unknown }).storage, page.compat.storage);
    page.close();
  });

  it('a chrome that never answers resolves claude.use to null instead of hanging the page', async () => {
    const env = runtimeDeps();
    const { frameProxy: _f, view } = (await import('./runtime-harness.ts')).frames(() => ({ onMessage: () => {} }));
    const { installClaudeCompat } = await import('../src/browser/compat.ts');
    const compat = installClaudeCompat({ view, timeoutMs: 20 });
    assert.equal(await compat.claude.use('db'), null);
    compat.dispose();
    void env;
  });
});
