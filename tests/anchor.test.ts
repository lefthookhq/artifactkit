import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindAnchor, similarity } from '../src/domain/anchor/binding.ts';

const anchor = (id: string, text: string) => ({ id, kind: id.split(':')[0]!, text });

test('an unchanged block binds exactly', () => {
  const anchors = [anchor('h2:abc:1', 'What changes for partners')];
  const binding = bindAnchor({ anchorId: 'h2:abc:1', anchorText: 'What changes for partners', version: 3 }, anchors);
  assert.deepEqual(binding, { status: 'bound', anchorId: 'h2:abc:1', exact: true });
});

test('an edited block is rebound by similarity, inside the same tag', () => {
  const anchors = [
    anchor('h2:xyz:1', 'What changes for partner teams'),
    anchor('p:qqq:1', 'What changes for partners'),
  ];
  const binding = bindAnchor({ anchorId: 'h2:abc:1', anchorText: 'What changes for partners', version: 3 }, anchors);
  assert.equal(binding.status, 'rebound');
  if (binding.status === 'rebound') {
    assert.equal(binding.anchorId, 'h2:xyz:1');
    assert.ok(binding.score >= 0.6);
  }
});

test('a deleted block is orphaned, keeping its quote', () => {
  const anchors = [anchor('h2:xyz:1', 'Completely different heading')];
  const binding = bindAnchor({ anchorId: 'h2:abc:1', anchorText: 'What changes for partners', version: 3 }, anchors);
  assert.equal(binding.status, 'orphaned');
  if (binding.status === 'orphaned') assert.equal(binding.quote, 'What changes for partners');
});

test('a whole-document thread needs no anchor', () => {
  assert.deepEqual(bindAnchor({ anchorId: null, anchorText: null, version: 1 }, []), { status: 'document' });
});

test('an empty anchor set orphans rather than guessing', () => {
  const binding = bindAnchor({ anchorId: 'h2:abc:1', anchorText: 'x', version: 1 }, []);
  assert.equal(binding.status, 'orphaned');
});

test('similarity is symmetric and bounded', () => {
  const pairs: [string, string][] = [
    ['the migration timeline', 'the migration timeline'],
    ['the migration timeline', 'migration timeline'],
    ['alpha', 'beta'],
  ];
  for (const [a, b] of pairs) {
    assert.equal(similarity(a, b), similarity(b, a));
    assert.ok(similarity(a, b) >= 0 && similarity(a, b) <= 1);
  }
  assert.equal(similarity('alpha', 'beta'), 0);
});
