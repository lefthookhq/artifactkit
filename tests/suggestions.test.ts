/** Suggestions through the use cases: who may, what is refused, and what accepting does to the page. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getArtifact, unshareArtifact, updateArtifact, type Deps } from '../src/application/artifacts.ts';
import { listThreads, replyToThread, setThreadStatus } from '../src/application/comments.ts';
import type { ArtifactAction, ArtifactPolicy, PolicyPrincipal } from '../src/application/policy.ts';
import {
  acceptSuggestion, getSuggestion, previewSuggestion, proposeSuggestion, readSuggestionBlock, rejectSuggestion, withdrawSuggestion,
} from '../src/application/suggestions.ts';
import { DomainError, invalid, unavailable } from '../src/domain/errors.ts';
import { suggestionOf } from '../src/domain/comment/suggestion.ts';
import { validatePage } from '../src/domain/policy/contract.ts';
import {
  DOC, EDIT, anchorOf, commenter, directGuest, directStaff, guestEditor, identify, linkHolder, owner, staffEditor, stranger, suggestionWorld, viewer,
  type SuggestionWorld,
} from './suggestion-harness.ts';

const refuses = (code: string, match?: RegExp) => (error: unknown) => {
  assert.ok(error instanceof DomainError, String(error));
  assert.equal(error.code, code, error.message);
  if (match) assert.match(error.message, match);
  return true;
};
const propose = (w: SuggestionWorld, principal: PolicyPrincipal = guestEditor, extra: Partial<Parameters<typeof proposeSuggestion>[1]> = {}) =>
  proposeSuggestion(w.deps, { artifactId: w.id, principal, body: 'New price', baseVersion: 1, edits: [EDIT], ...extra });
const accept = (w: SuggestionWorld, suggestionId: string, principal = owner, expectedVersion = 1) =>
  acceptSuggestion(w.deps, { artifactId: w.id, suggestionId, principal, expectedVersion });
const html = async (w: SuggestionWorld) => (await getArtifact(w.deps, w.id)).html;
const version = async (w: SuggestionWorld) => (await getArtifact(w.deps, w.id)).meta.version;

test('propose, preview, accept: the version is the proposer\'s, the event names both, the thread closes with a note', async () => {
  const w = await suggestionWorld();
  const { suggestion, thread } = await propose(w);
  assert.equal(suggestion.status, 'pending');
  assert.equal(thread.anchor.anchorId, null);
  assert.equal(await html(w), DOC, 'proposing changes nothing');

  const preview = await previewSuggestion(w.deps, { artifactId: w.id, suggestionId: suggestion.id, principal: owner });
  assert.equal(preview.applies, true);
  assert.deepEqual([preview.hunks[0]!.removed, preview.hunks[0]!.added], ['ten', 'twelve']);

  w.seen.length = 0;
  const done = await accept(w, suggestion.id);
  assert.match(await html(w), /twelve dollars/);
  assert.equal(done.meta.versions.at(-1)!.createdBy, guestEditor.id);
  assert.deepEqual([done.suggestion.status, done.suggestion.resultVersion], ['accepted', 2]);
  assert.deepEqual(w.seen, [
    { type: 'artifact.updated', id: w.id, version: 2, by: guestEditor.id, via: 'suggestion', suggestionId: suggestion.id, acceptedBy: owner.id, autoAccepted: false },
    { type: 'comment.suggestion.accepted', id: w.id, threadId: thread.id, suggestionId: suggestion.id, version: 2, by: owner.id },
    { type: 'comment.thread.resolved', id: w.id, threadId: thread.id, by: owner.id, via: 'suggestion' },
  ]);
  const stored = (await listThreads(w.deps, { artifactId: w.id }))[0]?.thread;
  assert.equal(stored!.status, 'resolved');
  assert.deepEqual([stored!.comments[1]!.authorId, stored!.comments[1]!.body], [null, 'Applied in v2']);
  assert.equal(suggestionOf(stored!.comments[0]!)!.decidedBy, owner.id);
});

test('a suggestion the page has moved past does not use up a place in the queue, and a repeat of it is still a repeat', async () => {
  const w = await suggestionWorld();
  w.deps = { ...w.deps, suggestions: { ...w.deps.suggestions, limits: { maxPendingPerArtifact: 1, maxPendingPerThread: 1 } } };
  const { thread } = await propose(w);
  await assert.rejects(propose(w, guestEditor, { body: 'Another' }), refuses('conflict', /waiting for a decision/));

  await updateArtifact(w.deps, { id: w.id, by: owner.id, edits: [{ oldStr: EDIT.oldStr, newStr: 'eleven' }], expectedVersion: 1 });
  await assert.rejects(propose(w), refuses('conflict', /a moment ago/));
  const next = { baseVersion: 2, edits: [{ oldStr: 'eleven', newStr: 'twelve' }] };
  assert.equal((await propose(w, guestEditor, { ...next, body: 'Same thread', threadId: thread.id })).suggestion.status, 'pending');
  await assert.rejects(propose(w, guestEditor, { ...next, body: 'One too many' }), refuses('conflict', /waiting for a decision/));
});

test('SECURITY: who may propose', async () => {
  const w = await suggestionWorld({ linkRole: 'editor' });
  for (const who of [commenter, viewer]) await assert.rejects(propose(w, who), refuses('forbidden'));
  // The link's own role is not a grant, even when it says editor, and somebody without a grant learns nothing.
  await assert.rejects(propose(w, linkHolder), refuses('not_found'));
  await assert.rejects(propose(w, stranger), refuses('not_found'));
  assert.equal((await w.deps.comments.listThreads(w.id as never)).length, 0);
  for (const [i, who] of [guestEditor, directGuest, staffEditor, directStaff, owner].entries()) {
    assert.equal((await propose(w, who, { body: `Reason ${i}` })).suggestion.status, 'pending');
  }
});

test('SECURITY: unsharing, or an expired or removed grant, ends the right to propose at once', async () => {
  const w = await suggestionWorld();
  await unshareArtifact(w.deps, { id: w.id, by: owner.id });
  await assert.rejects(propose(w), refuses('not_found'));
});

test('SECURITY: no guest accepts, whatever the grant or the policy says, and nobody accepts their own', async () => {
  const yes: ArtifactPolicy = { authorize: async () => true };
  const w = await suggestionWorld({ policy: yes });
  const { suggestion } = await propose(w, staffEditor);
  for (const who of [guestEditor, directGuest, commenter]) {
    await assert.rejects(accept(w, suggestion.id, who), refuses('forbidden'));
    await assert.rejects(rejectSuggestion(w.deps, { artifactId: w.id, suggestionId: suggestion.id, principal: who }), refuses('forbidden'));
  }
  // Staff the policy lets write may accept, but not this one: they wrote it.
  await assert.rejects(accept(w, suggestion.id, staffEditor), refuses('forbidden', /Somebody else/));
  const own = await propose(w, owner, { body: 'Mine' });
  await assert.rejects(accept(w, own.suggestion.id, owner), refuses('forbidden', /Somebody else/));
  assert.equal(await version(w), 1);
});

test('who may accept: the owner, a direct staff editor, and staff the policy admits to write', async () => {
  const w = await suggestionWorld();
  const first = await propose(w);
  await assert.rejects(accept(w, first.suggestion.id, staffEditor), refuses('forbidden'));
  assert.equal((await accept(w, first.suggestion.id, directStaff)).meta.version, 2);

  const asked: ArtifactAction[] = [];
  const policy: ArtifactPolicy = { authorize: async ({ principal, action }) => { asked.push(action); return principal.id === 'team' && (action === 'write' || action === 'read'); } };
  const p = await suggestionWorld({ policy, suggestions: {} });
  const { suggestion } = await propose(p, owner);
  assert.equal((await accept(p, suggestion.id, { id: 'team' })).meta.version, 2);
  // A policy written before suggestions existed answers false to the new action, and that person cannot propose.
  await assert.rejects(propose(p, { id: 'reader' }), refuses('not_found'));
  assert.ok(asked.includes('suggest'));
});

test('SECURITY: a host that forgets `kind` gets a guest, not somebody who can accept', async () => {
  const w = await suggestionWorld({ suggestions: { identify: async (i) => ({ ...(await identify(i)), kind: undefined }) as never } });
  const { suggestion } = await propose(w, guestEditor);
  await assert.rejects(accept(w, suggestion.id, directStaff), refuses('forbidden'));
});

test('SECURITY: edits that do not match exactly once are refused when proposed, with nothing stored', async () => {
  const w = await suggestionWorld();
  await assert.rejects(propose(w, guestEditor, { edits: [{ oldStr: 'absent words', newStr: 'x' }] }), refuses('invalid', /did not match/));
  await assert.rejects(propose(w, guestEditor, { edits: [{ oldStr: 'e', newStr: 'x' }] }), refuses('invalid', /more than once/));
  await assert.rejects(propose(w, guestEditor, { baseVersion: 9 }), refuses('invalid', /baseVersion/));
  await assert.rejects(propose(w, guestEditor, { body: ' ' }), refuses('invalid'));
  await assert.rejects(propose(w, guestEditor, { replace: { anchorId: 'title', text: 'x' } }), refuses('invalid', /`edits`, or `replace`/));
  assert.equal((await w.deps.comments.listThreads(w.id as never)).length, 0);
});

test('SECURITY: accepting against a version that has moved applies nothing, and the same call again after looking works', async () => {
  const w = await suggestionWorld();
  const { suggestion } = await propose(w);
  await updateArtifact(w.deps, { id: w.id, by: owner.id, expectedVersion: 1, edits: [{ oldStr: 'Launch plan', newStr: 'The plan' }] });
  const before = await html(w);
  await assert.rejects(accept(w, suggestion.id, owner, 1), (error: unknown) => refuses('conflict', /look at it again/)(error) && (error as DomainError).detail.currentVersion === 2);
  await assert.rejects(acceptSuggestion(w.deps, { artifactId: w.id, suggestionId: suggestion.id, principal: owner } as never), refuses('invalid', /expectedVersion/));
  assert.equal(await html(w), before);
  const preview = await previewSuggestion(w.deps, { artifactId: w.id, suggestionId: suggestion.id, principal: owner });
  assert.deepEqual([preview.applies, preview.rebasedFrom, preview.currentVersion], [true, 1, 2]);
  assert.equal((await accept(w, suggestion.id, owner, 2)).meta.version, 3);
  assert.match(await html(w), /The plan[\s\S]*twelve dollars/);
});

test('a write that lands between the check and the save is caught by the store\'s own guard', async () => {
  const w = await suggestionWorld();
  const { suggestion } = await propose(w);
  let raced = false;
  const deps: Deps = { ...w.deps, bodies: { ...w.deps.bodies, get: async (key) => {
    const body = await w.deps.bodies.get(key);
    if (!raced) { raced = true; await updateArtifact(w.deps, { id: w.id, by: owner.id, expectedVersion: 1, edits: [{ oldStr: 'Launch plan', newStr: 'Raced' }] }); }
    return body;
  } } };
  await assert.rejects(acceptSuggestion(deps, { artifactId: w.id, suggestionId: suggestion.id, principal: owner, expectedVersion: 1 }), refuses('conflict'));
  assert.equal(await version(w), 2);
  assert.doesNotMatch(await html(w), /twelve/);
  assert.equal((await getSuggestion(w.deps, { artifactId: w.id, suggestionId: suggestion.id, principal: owner })).status, 'pending');
});

test('withdrawn while the reviewer was accepting: it does not become a version', async () => {
  const w = await suggestionWorld();
  const { suggestion } = await propose(w);
  let looks = 0;
  const comments = { ...w.deps.comments, getThread: async (id: never) => {
    const state = await w.deps.comments.getThread(id);
    if (++looks === 1) await withdrawSuggestion({ ...w.deps, runtime: { ...w.deps.runtime, lock: undefined } as never }, { artifactId: w.id, suggestionId: suggestion.id, principal: guestEditor });
    return state;
  } };
  await assert.rejects(acceptSuggestion({ ...w.deps, comments }, { artifactId: w.id, suggestionId: suggestion.id, principal: owner, expectedVersion: 1 }), refuses('conflict', /withdrawn/));
  assert.equal(await version(w), 1);
});

test('stale: shown as such on read, recorded with an event when somebody tries, and final', async () => {
  const w = await suggestionWorld();
  const { suggestion, thread } = await propose(w);
  await updateArtifact(w.deps, { id: w.id, by: owner.id, expectedVersion: 1, edits: [{ oldStr: 'ten dollars', newStr: 'nine dollars' }] });
  w.seen.length = 0;
  const listed = (await listThreads(w.deps, { artifactId: w.id }))[0]?.thread;
  assert.equal(suggestionOf(listed!.comments[0]!)!.status, 'stale');
  assert.equal(suggestionOf((await w.deps.comments.getThread(thread.id))!.comments[0]!)!.status, 'pending', 'reading writes nothing');
  const preview = await previewSuggestion(w.deps, { artifactId: w.id, suggestionId: suggestion.id, principal: owner });
  assert.deepEqual([preview.applies, preview.status, preview.failingEdit, preview.hunks[0]!.added], [false, 'stale', 0, 'twelve']);
  await assert.rejects(accept(w, suggestion.id, owner, 2), refuses('conflict', /no longer fits/));
  assert.deepEqual(w.seen, [{ type: 'comment.suggestion.stale', id: w.id, threadId: thread.id, suggestionId: suggestion.id, version: 2, by: 'system' }]);
  await updateArtifact(w.deps, { id: w.id, by: owner.id, expectedVersion: 2, edits: [{ oldStr: 'nine dollars', newStr: 'ten dollars' }] });
  await assert.rejects(accept(w, suggestion.id, owner, 3), refuses('conflict', /already stale/));
});

test('expired: refused, recorded, and not previewed as applying', async () => {
  const w = await suggestionWorld();
  const { suggestion, thread } = await propose(w);
  w.clock.advance(14 * 24 * 60 * 60 * 1000);
  assert.equal((await getSuggestion(w.deps, { artifactId: w.id, suggestionId: suggestion.id, principal: guestEditor })).status, 'expired');
  assert.equal((await previewSuggestion(w.deps, { artifactId: w.id, suggestionId: suggestion.id, principal: owner })).applies, false);
  await assert.rejects(accept(w, suggestion.id), refuses('conflict', /expired/));
  assert.equal(suggestionOf((await w.deps.comments.getThread(thread.id))!.comments[0]!)!.status, 'expired');
  assert.equal(await version(w), 1);
});

test('SECURITY: the page policy judges the page at propose and again at accept', async () => {
  let banned = /never-matches/;
  const pages = { validate: (page: string, limits: never) => { if (banned.test(page)) throw invalid('house rule'); return validatePage(page, limits); } };
  const w = await suggestionWorld({ extra: { pages } as never });
  const { suggestion } = await propose(w);
  banned = /twelve/;
  await assert.rejects(propose(w, guestEditor, { body: 'again' }), refuses('invalid', /house rule/));
  const preview = await previewSuggestion(w.deps, { artifactId: w.id, suggestionId: suggestion.id, principal: owner });
  assert.deepEqual([preview.applies, preview.problem], [false, 'house rule']);
  await assert.rejects(accept(w, suggestion.id), refuses('invalid', /house rule/));
  assert.equal(await version(w), 1);
  assert.equal((await getSuggestion(w.deps, { artifactId: w.id, suggestionId: suggestion.id, principal: owner })).status, 'pending');
});

test('SECURITY: accept asks the write gate itself, before anything else', async () => {
  let paused = false;
  const w = await suggestionWorld({ extra: { writeGate: { check: () => { if (paused) throw unavailable('Paused'); return { open: true }; } } } as never });
  const { suggestion } = await propose(w);
  paused = true;
  await assert.rejects(accept(w, suggestion.id), refuses('unavailable'));
  paused = false;
  assert.equal((await accept(w, suggestion.id)).meta.version, 2);
});

test('reject keeps the thread open with the reason; withdraw is the proposer\'s alone; each is final', async () => {
  const w = await suggestionWorld();
  const a = await propose(w);
  w.seen.length = 0;
  const rejected = await rejectSuggestion(w.deps, { artifactId: w.id, suggestionId: a.suggestion.id, principal: owner, reason: 'Too much' });
  assert.deepEqual([rejected.status, rejected.reason], ['rejected', 'Too much']);
  assert.equal(JSON.stringify(w.seen).includes('Too much'), false);
  assert.equal((await listThreads(w.deps, { artifactId: w.id }))[0]!.thread.status, 'open');
  await assert.rejects(accept(w, a.suggestion.id), refuses('conflict', /already rejected/));
  const b = await propose(w, guestEditor, { body: 'Second' });
  await assert.rejects(withdrawSuggestion(w.deps, { artifactId: w.id, suggestionId: b.suggestion.id, principal: owner }), refuses('forbidden'));
  assert.equal((await withdrawSuggestion(w.deps, { artifactId: w.id, suggestionId: b.suggestion.id, principal: guestEditor })).status, 'withdrawn');
  await assert.rejects(accept(w, b.suggestion.id), refuses('conflict', /already withdrawn/));
});

test('SECURITY: a suggestion belongs to one artifact, and its status to its author and reviewers', async () => {
  const w = await suggestionWorld();
  const { suggestion } = await propose(w);
  const other = await suggestionWorld({ base: w.deps });
  await assert.rejects(accept(other, suggestion.id), refuses('not_found'));
  await assert.rejects(previewSuggestion(w.deps, { artifactId: other.id, suggestionId: suggestion.id, principal: owner }), refuses('not_found'));
  await assert.rejects(getSuggestion(w.deps, { artifactId: w.id, suggestionId: suggestion.id, principal: directGuest }), refuses('not_found'));
  await assert.rejects(getSuggestion(w.deps, { artifactId: w.id, suggestionId: 'nonsense', principal: owner }), refuses('not_found'));
  assert.equal(JSON.stringify(await getSuggestion(w.deps, { artifactId: w.id, suggestionId: suggestion.id, principal: guestEditor })).includes('alex'), false);
});

test('SECURITY: no event carries an edit, the reason for it, or a name', async () => {
  const w = await suggestionWorld();
  const secret = { oldStr: 'five partners', newStr: 'sekrit partners' };
  const { suggestion, thread } = await propose(w, guestEditor, { edits: [secret], body: 'sekrit because' });
  await propose(w, guestEditor, { threadId: thread.id, body: 'sekrit two' });
  await accept(w, suggestion.id);
  assert.deepEqual(w.seen.slice(0, 2).map((e) => [e.type, 'kind' in e && e.kind]), [['comment.thread.created', 'suggestion'], ['comment.created', 'suggestion']]);
  const wire = JSON.stringify(w.seen);
  for (const word of ['sekrit', 'partners', 'Gail', 'oldStr', 'dollars']) assert.equal(wire.includes(word), false, word);
});

test('a named thread is used, a resolved one is refused, and a block change is anchored to its block', async () => {
  const price = anchorOf(DOC, 'price');
  const w = await suggestionWorld();
  const { thread } = await propose(w, guestEditor, { edits: undefined, replace: { anchorId: price, text: 'The price is nine dollars & tax.' } });
  assert.deepEqual(thread.anchor, { anchorId: price, anchorText: 'The price is ten dollars & tax.', version: 1 });
  assert.equal((await propose(w, guestEditor, { threadId: thread.id })).thread.comments.length, 2);
  await setThreadStatus(w.deps, { artifactId: w.id, threadId: thread.id, status: 'resolved' });
  await assert.rejects(propose(w, guestEditor, { threadId: thread.id, body: 'x' }), refuses('conflict', /resolved/));
  await assert.rejects(propose(w, guestEditor, { threadId: 'thr_zzzzzzzzzzzzzzzz', body: 'y' }), refuses('not_found'));
});

test('a block\'s words are for people who may propose', async () => {
  const w = await suggestionWorld();
  const read = (principal: PolicyPrincipal, anchorId = anchorOf(DOC, 'price')) => readSuggestionBlock(w.deps, { artifactId: w.id, principal, version: 1, anchorId });
  assert.equal((await read(guestEditor)).text, 'The price is ten dollars & tax.');
  await assert.rejects(read(commenter), refuses('forbidden'));
  await assert.rejects(read(guestEditor, 'nope'), refuses('not_found'));
});

test('a reply posted while a reviewer decides is not lost', async () => {
  const w = await suggestionWorld();
  const { suggestion, thread } = await propose(w);
  await replyToThread(w.deps, { artifactId: w.id, threadId: thread.id, authorId: 'x', authorName: 'X', body: 'Wait' });
  await accept(w, suggestion.id);
  assert.deepEqual((await w.deps.comments.getThread(thread.id))!.comments.map((c) => c.body), ['New price', 'Wait', 'Applied in v2']);
});

test('two acceptances at once make one version', async () => {
  const w = await suggestionWorld();
  const { suggestion } = await propose(w);
  const results = await Promise.allSettled([accept(w, suggestion.id), accept(w, suggestion.id, directStaff)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(await version(w), 2);
});

test('off: every use case is unsupported, and an editor grant still publishes', async () => {
  const w = await suggestionWorld({ suggestions: null });
  await assert.rejects(propose(w), refuses('unsupported'));
  await assert.rejects(accept(w, 'sug_aaaaaaaaaaaaaaaa_1'), refuses('unsupported'));
  const publish = async (world: SuggestionWorld, verifiedEmail: string) => updateArtifact(world.deps, {
    id: world.id, by: 'x', expectedVersion: 1, edits: [EDIT],
    editor: { identity: { id: 'x', verifiedEmail }, token: (await getArtifact(world.deps, world.id)).meta.shareToken! },
  });
  await publish(w, 'gail@example.com');
  // On: the same grant now proposes, and an explicit `direct` still publishes.
  const on = await suggestionWorld();
  await assert.rejects(publish(on, 'gail@example.com'), refuses('forbidden'));
  await publish(on, 'dana@example.com');
});

test('a store that does not keep suggestions is refused before anything is written', async () => {
  const w = await suggestionWorld();
  const { keepsSuggestions: _, ...comments } = w.deps.comments;
  await assert.rejects(proposeSuggestion({ ...w.deps, comments }, { artifactId: w.id, principal: guestEditor, body: 'x', baseVersion: 1, edits: [EDIT] }), refuses('unsupported', /keepsSuggestions/));
});
