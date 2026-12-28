/** The pure half of suggestions: shape, limits, matching, the block-to-edit translation, and who an editor grant makes you. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessFor, maySuggest, normaliseAccess, readAccess, withEmailGrant, DEFAULT_ACCESS, type AccessSettings } from '../src/domain/access.ts';
import { editForBlock, readBlock } from '../src/domain/comment/block-edit.ts';
import {
  DEFAULT_SUGGESTION_LIMITS as LIMITS, applySuggestionEdits, assertRoomForSuggestion, parseSuggestionId, readSuggestion, statusAt,
  suggestionIdFor, suggestionOf, validateRejectReason, validateSuggestionEdits,
} from '../src/domain/comment/suggestion.ts';
import { CommentThread, asThreadId } from '../src/domain/comment/thread.ts';
import { DomainError } from '../src/domain/errors.ts';
import { DOC, anchorOf } from './suggestion-harness.ts';

const refuses = (code: string, match?: RegExp) => (error: unknown) => error instanceof DomainError && error.code === code && (!match || match.test(error.message));
const now = new Date('2026-01-01T00:00:00.000Z');
const edits = [{ oldStr: 'ten', newStr: 'twelve' }];
const thread = (at = now, body = 'Why') => CommentThread.open({
  id: asThreadId('thr_aaaaaaaaaaaaaaaa'), artifactId: 'art_0000000000000000', anchor: { anchorId: null, anchorText: null, version: 1 }, now: at,
  comment: { authorId: 'guest', authorName: 'Gail', body, suggestion: { baseVersion: 1, edits } },
});

test('edits: shape and every limit are refused, not trimmed', () => {
  const bad: unknown[] = [undefined, [], 'x', [null], [{ oldStr: 'a' }], [{ oldStr: '', newStr: 'b' }], [{ oldStr: 'a', newStr: 'b', all: true }]];
  for (const input of bad) assert.throws(() => validateSuggestionEdits(input, LIMITS), refuses('invalid'), JSON.stringify(input));
  const one = { oldStr: 'a', newStr: 'b' };
  assert.equal(validateSuggestionEdits(Array(10).fill(one), LIMITS).length, 10);
  assert.throws(() => validateSuggestionEdits(Array(11).fill(one), LIMITS), refuses('invalid', /10 edits/));
  assert.throws(() => validateSuggestionEdits([{ oldStr: 'a'.repeat(4001), newStr: '' }], LIMITS), refuses('invalid', /4000/));
  // Bytes, not characters, and across every edit together.
  const wide = { oldStr: 'a', newStr: '\u00e9'.repeat(2048) };
  assert.equal(validateSuggestionEdits([wide, wide], LIMITS).length, 2);
  assert.throws(() => validateSuggestionEdits([wide, wide, one], LIMITS), refuses('invalid', /8192/));
});

test('edits must each match exactly once, in order, and change something', () => {
  assert.equal(applySuggestionEdits('one two', [{ oldStr: 'two', newStr: 'three' }, { oldStr: 'three', newStr: 'four' }]).html, 'one four');
  assert.throws(() => applySuggestionEdits('one two', [{ oldStr: 'x', newStr: '' }]), refuses('invalid', /did not match/));
  assert.throws(() => applySuggestionEdits('one one', [{ oldStr: 'one', newStr: '' }]), refuses('invalid', /more than once/));
  assert.throws(() => applySuggestionEdits('aaa', [{ oldStr: 'aa', newStr: 'b' }]), refuses('invalid', /more than once/));
  assert.throws(() => applySuggestionEdits('one', [{ oldStr: 'one', newStr: 'one' }]), refuses('invalid', /change nothing/));
  try { applySuggestionEdits('one two', [{ oldStr: 'one', newStr: '1' }, { oldStr: 'zzz', newStr: '' }]); assert.fail(); }
  catch (error) { assert.equal((error as DomainError).detail.index, 1); }
});

test('a hunk shows the words that differ, on word boundaries, and never splits a surrogate pair', () => {
  const { hunks } = applySuggestionEdits('The price is ten dollars.', [{ oldStr: 'price is ten dollars', newStr: 'price is twelve dollars' }]);
  assert.deepEqual(hunks, [{ before: 'The price is ', removed: 'ten', added: 'twelve', after: ' dollars.' }]);
  const emoji = applySuggestionEdits('a \u{1F600} b', [{ oldStr: '\u{1F600}', newStr: '\u{1F601}' }]).hunks[0]!;
  assert.deepEqual([emoji.removed, emoji.added], ['\u{1F600}', '\u{1F601}']);
});

test('ids name their thread and comment, and nothing else parses', () => {
  const id = suggestionIdFor('thr_aaaaaaaaaaaaaaaa_c12');
  assert.equal(id, 'sug_aaaaaaaaaaaaaaaa_12');
  assert.deepEqual(parseSuggestionId(id), { threadId: 'thr_aaaaaaaaaaaaaaaa', commentId: 'thr_aaaaaaaaaaaaaaaa_c12' });
  for (const bad of ['', 'sug_x', 'sug_aaaaaaaaaaaaaaaa_0', 'thr_aaaaaaaaaaaaaaaa', `${id}\n`]) assert.throws(() => parseSuggestionId(bad), refuses('invalid'));
});

test('a suggestion takes one decision, an ordinary comment has no key at all, and one needs an author', () => {
  const t = thread();
  const id = suggestionOf(t.state.comments[0]!)!.id;
  t.reply({ authorId: null, authorName: 'x', body: 'ordinary', now });
  assert.equal('suggestion' in t.state.comments[1]!, false);
  assert.equal(suggestionOf(t.state.comments[1]!), null);
  t.decide({ suggestionId: id, decision: { status: 'rejected', by: 'alex', reason: 'No' }, now });
  assert.equal(suggestionOf(t.state.comments[0]!)!.reason, 'No');
  assert.throws(() => t.decide({ suggestionId: id, decision: { status: 'withdrawn', by: 'guest' }, now }), refuses('conflict', /already rejected/));
  assert.throws(() => t.decide({ suggestionId: 'sug_aaaaaaaaaaaaaaaa_2', decision: { status: 'stale' }, now }), refuses('not_found'));
  assert.throws(() => t.reply({ authorId: null, authorName: 'x', body: 'y', suggestion: { baseVersion: 1, edits }, now }), refuses('invalid', /identified/));
});

test('expiry is worked out on read; an unreadable date is expired; a decided one never expires', () => {
  const comment = thread().state.comments[0]!;
  const s = suggestionOf(comment)!;
  const at = (ms: number) => new Date(now.getTime() + ms);
  assert.equal(statusAt(comment, s, at(LIMITS.expiresAfterMs - 1), LIMITS), 'pending');
  assert.equal(statusAt(comment, s, at(LIMITS.expiresAfterMs), LIMITS), 'expired');
  assert.equal(statusAt({ ...comment, createdAt: 'nonsense' }, s, now, LIMITS), 'expired');
  assert.equal(statusAt(comment, { ...s, status: 'accepted' }, at(LIMITS.expiresAfterMs * 9), LIMITS), 'accepted');
});

test('waiting room: a repeat within the window, three on a thread, twenty on an artifact', () => {
  const check = (states: ReturnType<typeof thread>['state'][], extra: Partial<Parameters<typeof assertRoomForSuggestion>[0]> = {}) =>
    assertRoomForSuggestion({ threads: states, threadId: null, body: 'Other', edits, now, limits: LIMITS, ...extra });
  const t = thread();
  assert.throws(() => check([t.state], { body: ' Why ' }), refuses('conflict', /moment ago/));
  check([t.state], { body: 'Why', now: new Date(now.getTime() + LIMITS.duplicateWindowMs) });
  check([t.state], { body: 'Why', edits: [{ oldStr: 'ten', newStr: 'six' }] });
  t.reply({ authorId: 'g', authorName: 'g', body: '2', suggestion: { baseVersion: 1, edits }, now });
  check([t.state], { threadId: t.id });
  t.reply({ authorId: 'g', authorName: 'g', body: '3', suggestion: { baseVersion: 1, edits }, now });
  assert.throws(() => check([t.state], { threadId: t.id }), refuses('conflict', /thread already has 3/));
  t.decide({ suggestionId: 'sug_aaaaaaaaaaaaaaaa_1', decision: { status: 'withdrawn', by: 'guest' }, now });
  check([t.state], { threadId: t.id });
  assert.throws(() => check(Array.from({ length: 20 }, () => thread().state)), refuses('conflict', /artifact already has 20/));
});

test('storage: absent, null, a JSON string and an unreadable row', () => {
  const s = suggestionOf(thread().state.comments[0]!)!;
  assert.deepEqual(readSuggestion(JSON.stringify(s)), s);
  for (const bad of [undefined, null, '{', { ...s, status: 'approved' }, { ...s, edits: [{ oldStr: 1 }] }, { ...s, id: 'x' }]) assert.equal(readSuggestion(bad), null);
});

test('a reject reason is one plain line', () => {
  assert.equal(validateRejectReason(undefined), null);
  assert.equal(validateRejectReason('  '), null);
  assert.equal(validateRejectReason(' No '), 'No');
  for (const bad of [3, 'a\nb', 'a\u202eb', 'x'.repeat(501)]) assert.throws(() => validateRejectReason(bad), refuses('invalid'));
});

test('a block reads as its words, and rewriting it finds one exact edit in the source', () => {
  assert.deepEqual(readBlock(DOC, anchorOf(DOC, 'price')), { kind: 'p', text: 'The price is ten dollars & tax.', editable: true, reason: null });
  assert.equal(readBlock(DOC, 'missing'), null);
  const edit = editForBlock(DOC, anchorOf(DOC, 'price'), 'The price is ten dollars & <script>tax</script>.');
  const { html } = applySuggestionEdits(DOC, [edit]);
  assert.match(html, /The price is ten dollars &amp; &lt;script&gt;tax&lt;\/script&gt;\./);
  assert.doesNotMatch(html, /<script/);
  const bold = applySuggestionEdits(DOC, [editForBlock(DOC, anchorOf(DOC, 'date'), 'We launch in April with five partners.')]).html;
  assert.match(bold, /in <b>April<\/b> with/);
  assert.throws(() => editForBlock(DOC, anchorOf(DOC, 'date'), 'We start soon.'), refuses('invalid', /across formatting/));
  assert.throws(() => editForBlock(DOC, anchorOf(DOC, 'price'), 'The price is ten dollars & tax.'), refuses('invalid', /same/));
  assert.throws(() => editForBlock(DOC, anchorOf(DOC, 'price'), ' '), refuses('invalid'));
  // The same words twice on the page: the edit has to carry enough around it to mean this one.
  const twice = '<html><body><p data-artifact-key="a">Same words</p><p data-artifact-key="b">Same words</p></body></html>';
  assert.match(applySuggestionEdits(twice, [editForBlock(twice, anchorOf(twice, 'b'), 'Same thing')]).html, /"a">Same words<.*"b">Same thing</);
});

test('editMode: kept only when given, validated, and unknown stored values cannot publish', () => {
  const settings = normaliseAccess({ ...DEFAULT_ACCESS, grants: [{ email: 'a@example.com', role: 'editor' }, { email: 'b@example.com', role: 'editor', editMode: 'direct' }] });
  assert.equal('editMode' in settings.grants[0]!, false);
  assert.equal(settings.grants[1]!.editMode, 'direct');
  assert.throws(() => normaliseAccess({ ...DEFAULT_ACCESS, grants: [{ email: 'a@example.com', role: 'editor', editMode: 'auto' }] }), refuses('invalid', /editMode/));
  assert.equal(withEmailGrant({ settings, email: 'a@example.com', role: 'editor', editMode: 'suggest' }).grants.find((g) => g.email === 'a@example.com')!.editMode, 'suggest');
  const odd = { ...settings, grants: [{ email: 'a@example.com', role: 'editor', editMode: 'auto' }] } as unknown as AccessSettings;
  assert.equal(readAccess(odd).grants[0]!.editMode, 'suggest');
});

test('an editor who suggests can comment and not edit; the default is today until a deployment says otherwise', () => {
  const may = (editMode: 'suggest' | 'direct' | undefined, defaultEditMode?: 'suggest' | 'direct') => {
    const settings = normaliseAccess({ ...DEFAULT_ACCESS, grants: [{ email: 'a@example.com', role: 'editor', ...(editMode ? { editMode } : {}) }] });
    const { edit, comment } = accessFor({ owner: 'o', validLink: true, identity: { verifiedEmail: 'a@example.com' }, settings, now, ...(defaultEditMode ? { defaultEditMode } : {}) });
    return { edit, comment };
  };
  assert.deepEqual(may(undefined), { edit: true, comment: true });
  assert.deepEqual(may(undefined, 'suggest'), { edit: false, comment: true });
  assert.deepEqual(may('direct', 'suggest'), { edit: true, comment: true });
  assert.deepEqual(may('suggest'), { edit: false, comment: true });
});

test('only a live link, a verified address and an editor grant in force may suggest; the link role never does', () => {
  const settings = normaliseAccess({ ...DEFAULT_ACCESS, linkRole: 'editor', grants: [{ email: 'a@example.com', role: 'editor', expiresAt: '2026-02-01T00:00:00Z' }, { email: 'c@example.com', role: 'contributor' }] });
  const ask = (verifiedEmail: string | undefined, validLink = true, at = now) => maySuggest({ owner: 'o', validLink, identity: verifiedEmail ? { verifiedEmail } : {}, settings, now: at });
  assert.equal(ask('A@example.com'), true);
  assert.equal(ask(undefined), false);
  assert.equal(ask('a@example.com', false), false);
  assert.equal(ask('a@example.com', true, new Date('2026-03-01T00:00:00Z')), false);
  assert.equal(ask('c@example.com'), false);
  assert.equal(ask('someone@example.com'), false);
});
