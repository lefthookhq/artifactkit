import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFragment, normalizeFragmentDetailed, FRAGMENT_RESET } from '../src/domain/policy/fragment.ts';
import { validatePage } from '../src/domain/policy/contract.ts';
import { scanTags } from '../src/domain/policy/html-scan.ts';
import { publishArtifact, getArtifact } from '../src/application/artifacts.ts';
import { memoryHarness, PAGE } from './helpers.ts';

const FRAGMENT = '<title>Queue</title><style>h1{color:red}</style><h1>Hi</h1><script>document.title="x"</script>';

test('a fragment becomes the documented skeleton with its title lifted into <head>', () => {
  const { html, wrapped, title } = normalizeFragmentDetailed(FRAGMENT);
  assert.equal(wrapped, true);
  assert.equal(title, '<title>Queue</title>');
  assert.equal(
    html,
    '<!doctype html><html><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
      '<title>Queue</title>' +
      `<style>${FRAGMENT_RESET}</style></head><body>` +
      '<style>h1{color:red}</style><h1>Hi</h1><script>document.title="x"</script></body></html>',
  );
  validatePage(html);
});

test('normalizing is idempotent, and a complete document is returned byte for byte', () => {
  const once = normalizeFragment(FRAGMENT);
  assert.equal(normalizeFragment(once), once);
  assert.equal(normalizeFragment(PAGE), PAGE);
  const sloppy = '<html><body>no doctype</body></html>';
  assert.equal(normalizeFragment(sloppy), sloppy, 'whatever the validator accepts is left alone');
});

test('it refuses nothing: empty input is returned for the validator to reject in its own words', () => {
  assert.equal(normalizeFragment(''), '');
  assert.equal(normalizeFragment('   '), '   ');
  assert.throws(() => validatePage(normalizeFragment('')), /empty/);
});

test('a fragment without a title is wrapped with no <title>; a title inside a script or comment is not lifted', () => {
  const plain = normalizeFragment('<p>hello</p>');
  assert.ok(!plain.includes('<title'));
  const tricky = '<!-- <title>no</title> --><script>var s = "<title>nope</title>"</script><p>x</p>';
  const out = normalizeFragmentDetailed(tricky);
  assert.equal(out.title, null);
  assert.ok(out.html.includes(tricky));
});

test('the scanner skips comments, raw text and quoted attribute values', () => {
  const names = scanTags('<!-- <head> --><script>"<head>"</script><p title="a>b"><textarea><head></textarea><head>').map((t) => t.name + (t.closing ? '/' : ''));
  assert.deepEqual(names, ['script', 'script/', 'p', 'textarea', 'textarea/', 'head']);
});

test('publish with normalize wraps the fragment; without it the strict validator still refuses', async () => {
  const { deps } = await memoryHarness();
  await assert.rejects(() => publishArtifact(deps, { title: 'T', html: FRAGMENT, owner: 'sean' }), /complete HTML document/);
  const { meta } = await publishArtifact(deps, { title: 'T', html: FRAGMENT, owner: 'sean', normalize: true });
  assert.equal((await getArtifact(deps, meta.id)).html, normalizeFragment(FRAGMENT));
});
