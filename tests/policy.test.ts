import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_LIMITS, validatePage } from '../src/domain/policy/contract.ts';
import { artifactCsp } from '../src/domain/policy/csp.ts';
import { PAGE } from './helpers.ts';

const rejects = (html: string, pattern: RegExp) =>
  assert.throws(() => validatePage(html, DEFAULT_LIMITS), (error: any) => error.code === 'invalid' && pattern.test(error.message));

test('a plain self-contained page passes and reports its size', () => {
  const report = validatePage(PAGE, DEFAULT_LIMITS);
  assert.equal(report.bytes, Buffer.byteLength(PAGE));
});

test('a page that is not a full document is refused', () => {
  rejects('<h1>fragment</h1>', /complete HTML document/);
});

test('oversized pages name the limit in KB', () => {
  const big = `<!doctype html><html><body>${'x'.repeat(DEFAULT_LIMITS.maxBytes)}</body></html>`;
  rejects(big, /limit is 512 KB/);
});

test('scripts may come from an allowed CDN and not from anywhere else', () => {
  assert.doesNotThrow(() =>
    validatePage('<!doctype html><html><script src="https://cdn.jsdelivr.net/npm/d3@7"></script></html>', DEFAULT_LIMITS),
  );
  rejects('<!doctype html><html><script src="https://evil.example/x.js"></script></html>', /not allowed/);
  rejects('<!doctype html><html><script src="http://cdn.jsdelivr.net/x.js"></script></html>', /https/);
});

test('remote images are refused; inline data URIs are not', () => {
  rejects('<!doctype html><html><img src="https://example.com/a.png"></html>', /not allowed/);
  assert.doesNotThrow(() => validatePage('<!doctype html><html><img src="data:image/png;base64,AAA"></html>', DEFAULT_LIMITS));
});

test('network calls inside inline script are refused with the reason', () => {
  rejects('<!doctype html><html><script>fetch("/x")</script></html>', /connect-src is 'none'/);
  rejects('<!doctype html><html><script>new WebSocket("wss://x")</script></html>', /WebSocket/);
});

test('the CSP is built from the same limits, and nothing can connect out', () => {
  const csp = artifactCsp({ limits: DEFAULT_LIMITS, frameAncestors: ['https://admin.example.com'] });
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /frame-ancestors https:\/\/admin\.example\.com/);
  assert.match(csp, /sandbox allow-scripts/);
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.match(csp, /script-src 'unsafe-inline' 'unsafe-eval' .*https:\/\/cdn\.jsdelivr\.net/);
});

test('no frame ancestors means nobody may frame it', () => {
  assert.match(artifactCsp({ limits: DEFAULT_LIMITS }), /frame-ancestors 'none'/);
});
