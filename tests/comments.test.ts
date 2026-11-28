import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listThreads, openThread, replyToThread, setThreadStatus } from '../src/application/comments.ts';
import { publishArtifact } from '../src/application/artifacts.ts';
import { memoryHarness, PAGE } from './helpers.ts';

const anchors = [
  { id: 'h2:aaa:1', kind: 'h2', text: 'What changes for partners' },
  { id: 'table:bbb:1', kind: 'table', text: 'Migration timeline three phases' },
];

async function withArtifact() {
  const harness = await memoryHarness();
  const { meta } = await publishArtifact(harness.deps, { title: 'Frigg 2.0', html: PAGE, owner: 'sean' });
  return { ...harness, id: meta.id };
}

test('a comment opens a thread bound to an anchor and a version', async () => {
  const { deps, id } = await withArtifact();
  const thread = await openThread(deps, {
    artifactId: id,
    anchorId: 'h2:aaa:1',
    anchorText: 'What changes for partners',
    version: 1,
    authorId: 'u1',
    authorName: 'Sean',
    body: 'Can we lead with the timeline?',
  });
  assert.equal(thread.status, 'open');
  assert.equal(thread.comments.length, 1);
  assert.equal(thread.anchor.version, 1);
});

test('replies append, resolve closes, and replying to a resolved thread is refused', async () => {
  const { deps, id } = await withArtifact();
  const opened = await openThread(deps, {
    artifactId: id,
    anchorId: null,
    anchorText: null,
    version: 1,
    authorId: 'u1',
    authorName: 'Sean',
    body: 'Whole-document note',
  });

  const replied = await replyToThread(deps, { threadId: opened.id, authorId: 'u2', authorName: 'Priya', body: 'Agreed' });
  assert.equal(replied.comments.length, 2);

  const resolved = await setThreadStatus(deps, { threadId: opened.id, status: 'resolved' });
  assert.equal(resolved.status, 'resolved');
  assert.ok(resolved.resolvedAt);

  await assert.rejects(
    () => replyToThread(deps, { threadId: opened.id, authorId: 'u1', authorName: 'Sean', body: 'one more' }),
    (error: any) => error.code === 'conflict',
  );

  const reopened = await setThreadStatus(deps, { threadId: opened.id, status: 'open' });
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.resolvedAt, null);
});

test('empty comments are refused', async () => {
  const { deps, id } = await withArtifact();
  await assert.rejects(
    () => openThread(deps, { artifactId: id, anchorId: null, anchorText: null, version: 1, authorId: 'u1', authorName: 'Sean', body: '   ' }),
    (error: any) => error.code === 'invalid',
  );
});

test('binding is computed per read against the anchors of the version being shown', async () => {
  const { deps, id } = await withArtifact();
  await openThread(deps, {
    artifactId: id,
    anchorId: 'h2:aaa:1',
    anchorText: 'What changes for partners',
    version: 1,
    authorId: 'u1',
    authorName: 'Sean',
    body: 'note',
  });

  const [bound] = await listThreads(deps, { artifactId: id, anchors });
  assert.equal(bound?.binding.status, 'bound');

  const moved = [{ id: 'h2:ccc:1', kind: 'h2', text: 'What changes for partner teams' }];
  const [rebound] = await listThreads(deps, { artifactId: id, anchors: moved });
  assert.equal(rebound?.binding.status, 'rebound');

  const [orphaned] = await listThreads(deps, { artifactId: id, anchors: [{ id: 'table:zzz:1', kind: 'table', text: 'nope' }] });
  assert.equal(orphaned?.binding.status, 'orphaned');

  const [noAnchors] = await listThreads(deps, { artifactId: id });
  assert.equal(noAnchors?.binding.status, 'orphaned');
});

test('commenting an artifact that does not exist is a not_found', async () => {
  const { deps } = await withArtifact();
  await assert.rejects(
    () =>
      openThread(deps, {
        artifactId: 'art_0000000000000000',
        anchorId: null,
        anchorText: null,
        version: 1,
        authorId: 'u1',
        authorName: 'Sean',
        body: 'x',
      }),
    (error: any) => error.code === 'not_found',
  );
});
