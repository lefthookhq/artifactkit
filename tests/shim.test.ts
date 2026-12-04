import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createArtifactHandler } from '../src/http/handler.ts';
import { artifactCsp } from '../src/domain/policy/csp.ts';
import { DEFAULT_LIMITS } from '../src/domain/policy/contract.ts';
import { CONTRACT } from '../src/domain/capability/registry.ts';
import { mintViewToken, publishArtifact, shareArtifact } from '../src/application/artifacts.ts';
import {
  COMPAT_SHIM_SOURCE,
  COMPAT_SHIM_VERSION,
  allowShimInCsp,
  compatShimTag,
  hasCompatShim,
  injectCompatShim,
} from '../src/browser/shim.ts';
import { memoryHarness, PAGE } from './helpers.ts';
// @ts-expect-error plain .mjs build helper
import { buildShim } from '../scripts/compat-shim-build.mjs';

const HOST = 'artifacts.example.com';
const req = (path: string) => new Request(`https://${HOST}${path}`, { headers: { host: HOST } });
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

async function setup(options: { injectShim?: boolean; comments?: boolean } = {}) {
  const harness = await memoryHarness();
  const plain = await publishArtifact(harness.deps, { title: 'Plain', html: PAGE, owner: 'sean' });
  const capable = await publishArtifact(harness.deps, { title: 'Capable', html: PAGE, owner: 'sean', capabilities: { db: {} } });
  const handler = createArtifactHandler({
    deps: harness.deps,
    artifactsHost: HOST,
    frameAncestors: ['https://admin.example.com'],
    nowSeconds: () => 1_000_000,
    ...options,
  });
  const viewOf = async (id: string) => handler(req(`/v/${id}?t=${encodeURIComponent(await mintViewToken(harness.deps, { id, exp: 1_000_300 }))}`));
  return { ...harness, plain: plain.meta.id, capable: capable.meta.id, handler, viewOf };
}

test('the committed shim is current: rebuilding it yields the same bytes', async () => {
  const { file } = await buildShim();
  assert.equal(file, await readFile(new URL('../src/browser/compat-shim.generated.ts', import.meta.url), 'utf8'));
});

test('the shim is self-contained: no network, no imports, no script-ending text, versioned with the contract', () => {
  assert.ok(COMPAT_SHIM_SOURCE.length > 1000);
  assert.ok(!/<\/script/i.test(COMPAT_SHIM_SOURCE) && !COMPAT_SHIM_SOURCE.includes('<!--'));
  // The only URL is the SVG namespace in generated avatars: an identifier, never fetched.
  assert.ok(!/\bimport\s*\(|\brequire\(|https?:\/\//.test(COMPAT_SHIM_SOURCE.replaceAll('http://www.w3.org/2000/svg', '')), 'nothing fetched or loaded');
  assert.ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket/.test(COMPAT_SHIM_SOURCE), 'the page stays network-less');
  assert.match(COMPAT_SHIM_VERSION, new RegExp(`^${CONTRACT}\\+[0-9a-f]{12}$`));
  assert.ok(compatShimTag().startsWith(`<script data-artifactkit-shim="${COMPAT_SHIM_VERSION}">`));
});

test('a staff view of a page that declares capabilities carries the shim once, first in <head>, with the CSP unchanged', async () => {
  const { capable, viewOf } = await setup();
  const response = await viewOf(capable);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.equal(count(html, 'data-artifactkit-shim'), 1);
  assert.ok(html.startsWith('<!doctype html><html><head><script data-artifactkit-shim='), 'first thing in <head>, after the doctype');
  assert.ok(html.indexOf('data-artifactkit-shim') < html.indexOf('<title>'));
  assert.equal(
    response.headers.get('content-security-policy'),
    artifactCsp({ limits: DEFAULT_LIMITS, frameAncestors: ['https://admin.example.com'] }),
    'same Limits, same policy: the contract already allows inline script, and a hash would disable the author\'s own',
  );
});

test('a share link carries the shim too, with the share CSP', async () => {
  const { deps, capable, handler } = await setup();
  const { token } = await shareArtifact(deps, { id: capable, by: 'sean' });
  const response = await handler(req(`/s/${token}`));
  const html = await response.text();
  assert.equal(count(html, 'data-artifactkit-shim'), 1);
  assert.equal(response.headers.get('content-security-policy'), artifactCsp({ limits: DEFAULT_LIMITS, frameAncestors: [] }));
});

test('a page that declares nothing is served byte for byte, on staff and share routes', async () => {
  const { deps, plain, handler, viewOf } = await setup();
  assert.equal(await (await viewOf(plain)).text(), PAGE);
  const { token } = await shareArtifact(deps, { id: plain, by: 'sean' });
  assert.equal(await (await handler(req(`/s/${token}`))).text(), PAGE);
});

test('injectShim: false leaves a capable page alone (the embedder bundles its own)', async () => {
  const { capable, viewOf } = await setup({ injectShim: false });
  assert.equal(await (await viewOf(capable)).text(), PAGE);
});

test('the shim and the comment picker coexist on a staff view', async () => {
  const { capable, viewOf } = await setup({ comments: true });
  const html = await (await viewOf(capable)).text();
  assert.equal(count(html, 'data-artifactkit-shim'), 1);
  assert.equal(count(html, 'artifactkit-comment-picker'), 1);
});

test('double injection is impossible, and a marker hidden in a comment or string does not fool it', () => {
  const once = injectCompatShim(PAGE);
  assert.equal(injectCompatShim(once), once);
  assert.ok(hasCompatShim(once));
  const decoy = '<!doctype html><html><head><!-- <script data-artifactkit-shim></script> --><script>var s="<script data-artifactkit-shim>"</script></head><body></body></html>';
  assert.ok(!hasCompatShim(decoy));
  assert.equal(count(injectCompatShim(decoy), '<script data-artifactkit-shim='), 1 + 0, 'real tag added; decoys did not count');
});

test('injection point is safe for odd structure', () => {
  const doctypeFirst = (html: string) => injectCompatShim(html).startsWith(html.slice(0, html.indexOf('>') + 1) + '<script data-artifactkit-shim');
  // attributes and uppercase on head, a head inside a comment first
  const a = '<!DOCTYPE html><html lang="en"><!-- <head> --><HEAD data-x=">"><title>t</title></HEAD><body></body></html>';
  const outA = injectCompatShim(a);
  assert.ok(outA.indexOf('data-artifactkit-shim') > outA.indexOf('<HEAD data-x=">">'));
  assert.ok(outA.indexOf('data-artifactkit-shim') < outA.indexOf('<title>'));
  // no head: straight after <html ...>
  const b = '<!doctype html><html lang="en"><body><p>x</p></body></html>';
  assert.ok(injectCompatShim(b).startsWith('<!doctype html><html lang="en"><script data-artifactkit-shim'));
  // doctype only: after the doctype, never before it (that would flip quirks mode)
  const c = '<!doctype html><p>no html tag</p>';
  assert.ok(doctypeFirst(c));
  // a <head> that only appears after the body started is not a head
  const d = '<!doctype html><html><body><head></head></body></html>';
  const outD = injectCompatShim(d);
  assert.ok(outD.indexOf('data-artifactkit-shim') < outD.indexOf('<body>'));
  // <html> only inside a comment (the validator would still accept it): prepended
  const e = '<!-- <html> --><p>x</p>';
  assert.ok(injectCompatShim(e).startsWith('<script data-artifactkit-shim'));
  // BOM stays first
  assert.ok(injectCompatShim('﻿<!-- <html> -->').startsWith('﻿<script'));
  // unterminated tag: still returns something sane, no throw
  assert.ok(injectCompatShim('<!doctype html><html><head><title').includes('data-artifactkit-shim'));
  // the author's own markup is preserved verbatim around the insertion
  assert.equal(injectCompatShim(a).replace(compatShimTag(), ''), a);
});

test('a policy without unsafe-inline gets the shim hash; the contract policy is returned unchanged', () => {
  const contract = artifactCsp({ limits: DEFAULT_LIMITS });
  assert.equal(allowShimInCsp(contract), contract);
  const strict = "default-src 'none'; script-src https://unpkg.com; style-src 'unsafe-inline'";
  const hashed = allowShimInCsp(strict);
  assert.match(hashed, /script-src https:\/\/unpkg\.com 'sha256-[A-Za-z0-9+/]+=*'/);
  assert.equal(allowShimInCsp(hashed), hashed, 'idempotent');
  assert.match(hashed, /style-src 'unsafe-inline'$/);
});
