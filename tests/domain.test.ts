import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Artifact, asArtifactId } from '../src/domain/artifact/artifact.ts';
import { DEFAULT_LIMITS } from '../src/domain/policy/contract.ts';
import { PAGE } from './helpers.ts';

const id = asArtifactId('art_0123456789abcdef');
const now = new Date('2026-01-01T00:00:00Z');

test('legacy 22-character ids are accepted so a migration does not rewrite keys', () => {
  assert.equal(asArtifactId('Zm9vYmFyYmF6cXV4MTIzNA'), 'Zm9vYmFyYmF6cXV4MTIzNA');
  assert.throws(() => asArtifactId('not-an-id'), (error: any) => error.code === 'invalid');
});

test('publishing starts at version 1 and stores the body', () => {
  const artifact = Artifact.create({ id, title: ' Roadmap ', html: PAGE, owner: 'sean', now, limits: DEFAULT_LIMITS });
  assert.equal(artifact.version, 1);
  assert.equal(artifact.meta.title, 'Roadmap');
  assert.equal(artifact.htmlAt(), PAGE);
  assert.deepEqual(artifact.pullEvents().map((e) => e.type), ['artifact.published']);
});

test('an update against a stale version is refused, with the current version in the detail', () => {
  const artifact = Artifact.create({ id, title: 'Roadmap', html: PAGE, owner: 'sean', now, limits: DEFAULT_LIMITS });
  artifact.update({ expectedVersion: 1, by: 'sean', now, limits: DEFAULT_LIMITS, html: PAGE.replace('Hello', 'Hi') });

  assert.throws(
    () => artifact.update({ expectedVersion: 1, by: 'sean', now, limits: DEFAULT_LIMITS, html: PAGE }),
    (error: any) => error.code === 'conflict' && error.detail.currentVersion === 2,
  );
  assert.equal(artifact.version, 2);
});

test('edits are ordered literal replacements and must match exactly once', () => {
  const artifact = Artifact.create({ id, title: 'Roadmap', html: PAGE, owner: 'sean', now, limits: DEFAULT_LIMITS });
  const entry = artifact.update({
    expectedVersion: 1,
    by: 'sean',
    now,
    limits: DEFAULT_LIMITS,
    edits: [
      { oldStr: '<h1>Hello</h1>', newStr: '<h1>Hello there</h1>' },
      { oldStr: 'World', newStr: 'World.' },
    ],
  });
  assert.equal(entry.version, 2);
  assert.match(artifact.htmlAt(2), /Hello there/);

  assert.throws(
    () => artifact.update({ expectedVersion: 2, by: 'sean', now, limits: DEFAULT_LIMITS, edits: [{ oldStr: 'nope', newStr: 'x' }] }),
    (error: any) => error.code === 'invalid',
  );
});

test('an edit matching twice is refused rather than guessed', () => {
  const html = '<!doctype html><html><body><p>a</p><p>a</p></body></html>';
  const artifact = Artifact.create({ id, title: 'T', html, owner: 'sean', now, limits: DEFAULT_LIMITS });
  assert.throws(
    () => artifact.update({ expectedVersion: 1, by: 'sean', now, limits: DEFAULT_LIMITS, edits: [{ oldStr: '<p>a</p>', newStr: '<p>b</p>' }] }),
    (error: any) => error.code === 'invalid' && /more than once/.test(error.message),
  );
});

test('only the owner may change or share', () => {
  const artifact = Artifact.create({ id, title: 'T', html: PAGE, owner: 'sean', now, limits: DEFAULT_LIMITS });
  assert.throws(() => artifact.assertOwner('someone-else'), (error: any) => error.code === 'forbidden');
  assert.throws(
    () => artifact.update({ expectedVersion: 1, by: 'other', now, limits: DEFAULT_LIMITS, html: PAGE }),
    (error: any) => error.code === 'invalid' || error.code === 'forbidden',
  );
});

test('sharing is idempotent and unsharing clears the token', () => {
  const artifact = Artifact.create({ id, title: 'T', html: PAGE, owner: 'sean', now, limits: DEFAULT_LIMITS });
  assert.deepEqual(artifact.share({ token: 'abc', by: 'sean' }), { token: 'abc', changed: true });
  assert.deepEqual(artifact.share({ token: 'abc', by: 'sean' }), { token: 'abc', changed: false });
  assert.equal(artifact.unshare({ by: 'sean' }).changed, true);
  assert.equal(artifact.meta.shareToken, null);
});

test('snapshot keeps bytes and timestamps but never the bodies', () => {
  const artifact = Artifact.create({ id, title: 'T', html: PAGE, owner: 'sean', now, limits: DEFAULT_LIMITS });
  const snapshot = artifact.snapshot();
  assert.equal('html' in (snapshot.versions[0] as object), false);
  assert.ok(snapshot.versions[0]!.bytes > 0);
  assert.deepEqual(artifact.bodies(), [{ key: `${id}/1`, html: PAGE }]);
});
