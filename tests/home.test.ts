/**
 * The root page: a lost-and-found document for the two people who arrive at `/` — a reader who lost
 * a share link, and an owner looking for sign-in. Off unless configured, and never an artifact.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArtifactHandler, type HomeOptions } from '../src/http/handler.ts';
import { createApp } from '../src/http/app.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { DEFAULT_DOCS_URL, REPO_URL } from '../src/http/home-page.ts';
import { memoryHarness } from './helpers.ts';

const HOST = 'artifacts.example.com';
const SIGN_IN = 'https://id.example.com/sign-in';
const DASHBOARD = 'https://artifacts.example.com/dashboard';
const DOCS = 'https://docs.example.com/artifacts';
const SUPPORT = 'support@example.com';

async function setup(home?: HomeOptions) {
  const harness = await memoryHarness();
  const handler = createArtifactHandler({
    deps: harness.deps,
    artifactsHost: HOST,
    frameAncestors: [],
    ...(home ? { home } : {}),
  });
  return { ...harness, handler };
}

const get = (path = '/', host = HOST, method = 'GET') =>
  new Request(`https://${host}${path}`, { method, headers: { host } });

const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

test('the root serves the home page with every link interpolated', async () => {
  const { handler } = await setup({
    brand: 'Example',
    signInUrl: SIGN_IN,
    dashboardUrl: DASHBOARD,
    docsUrl: DOCS,
    supportEmail: SUPPORT,
  });
  const response = await handler(get('/'));

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html; charset=utf-8$/);

  const html = await response.text();
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<h1>Pages agents wrote, published here\.<\/h1>/);
  assert.ok(html.indexOf('<h1>') < html.indexOf('<h2'), 'headings start at h1 and descend');
  assert.ok(html.indexOf('You were probably shared a link') < html.indexOf('Looking for your own pages?'));
  assert.ok(html.indexOf('Looking for your own pages?') < html.indexOf('What a page can and cannot do here'));
  assert.match(html, /<code>\/s\/<\/code>/, 'the page explains what a share link looks like');

  assert.ok(html.includes(`href="${SIGN_IN}"`));
  assert.ok(html.includes(`href="${DASHBOARD}"`));
  assert.ok(html.includes(`href="${DOCS}"`));
  assert.ok(html.includes(`href="mailto:${SUPPORT}"`));
  assert.match(html, /Example/);
});

test('every configured URL appears exactly once', async () => {
  const { handler } = await setup({
    signInUrl: SIGN_IN,
    dashboardUrl: DASHBOARD,
    docsUrl: DOCS,
    supportEmail: SUPPORT,
  });
  const html = await (await handler(get('/'))).text();

  assert.equal(occurrences(html, SIGN_IN), 1);
  assert.equal(occurrences(html, DASHBOARD), 1);
  assert.equal(occurrences(html, DOCS), 1);
  assert.equal(occurrences(html, SUPPORT), 1);
});

test('nothing renders an undefined or an empty href', async () => {
  for (const home of [
    { brand: 'Example', signInUrl: SIGN_IN, dashboardUrl: DASHBOARD, docsUrl: DOCS, supportEmail: SUPPORT },
    {},
  ] satisfies HomeOptions[]) {
    const { handler } = await setup(home);
    const html = await (await handler(get('/'))).text();

    assert.doesNotMatch(html, /undefined/);
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1] ?? '');
    assert.ok(hrefs.length > 0);
    for (const href of hrefs) {
      assert.ok(href.trim().length > 0, `empty href in:\n${html}`);
      assert.doesNotMatch(href, /undefined/);
    }
  }
});

test('the page is ours: no artifact CSP, no sandbox, no Vary', async () => {
  const { handler } = await setup({ signInUrl: SIGN_IN });
  const response = await handler(get('/'));

  const csp = response.headers.get('content-security-policy') ?? '';
  assert.match(csp, /default-src 'none'/);
  assert.doesNotMatch(csp, /sandbox/, 'the home page is our document, not a sandboxed artifact');
  assert.doesNotMatch(csp, /script-src/, 'the page loads no scripts, ours or an author’s');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
  assert.equal(response.headers.get('vary'), null, 'Vary is left untouched');
});

test('without a brand the page says "artifacts" generically', async () => {
  const { handler } = await setup({});
  const html = await (await handler(get('/'))).text();

  assert.match(html, /<p class="lockup">artifacts<\/p>/);
  assert.doesNotMatch(html, /Sign in/, 'no sign-in link is invented when none is configured');
  assert.doesNotMatch(html, /dashboard/i);
  assert.doesNotMatch(html, /Email support/);
  assert.equal(occurrences(html, DEFAULT_DOCS_URL), 1);
  assert.equal(occurrences(html, REPO_URL), 1);
});

test('a configured brand is a two-word lockup and the project stays named', async () => {
  const { handler } = await setup({ brand: 'Acme' });
  const html = await (await handler(get('/'))).text();

  assert.match(html, /<p class="lockup">Acme <span class="kind">artifacts<\/span><\/p>/);
  assert.match(html, /artifactkit/);
});

test('disabled or unconfigured means the old 404 at /', async () => {
  const unconfigured = await setup();
  assert.equal((await unconfigured.handler(get('/'))).status, 404);

  const disabled = await setup({ enabled: false, signInUrl: SIGN_IN });
  assert.equal((await disabled.handler(get('/'))).status, 404);

  // Enabled explicitly behaves the same as `home: {}`.
  const enabled = await setup({ enabled: true });
  assert.equal((await enabled.handler(get('/'))).status, 200);
});

test('unknown paths keep their current behaviour while home is on', async () => {
  const { handler } = await setup({ signInUrl: SIGN_IN });
  assert.equal((await handler(get('/nope'))).status, 404);
  assert.equal((await handler(get('/index.html'))).status, 404);
  assert.equal((await handler(get('/s/short'))).status, 404);
  assert.equal((await handler(get('/v/not-an-id'))).status, 404);
});

test('the home page answers only on the artifacts host', async () => {
  const { handler } = await setup({ signInUrl: SIGN_IN });
  assert.equal((await handler(get('/', 'internal-mcp.example.com'))).status, 404);
});

test('HEAD returns the home page headers and no body, and POST is refused', async () => {
  const { handler } = await setup({ signInUrl: SIGN_IN });
  const head = await handler(get('/', HOST, 'HEAD'));
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.equal(await head.text(), '');

  assert.equal((await handler(get('/', HOST, 'POST'))).status, 405);
});

test('createApp threads the home options through to the artifacts handler', async () => {
  const harness = await memoryHarness();
  const app = createApp({
    deps: harness.deps,
    auth: anonymousAuth('sean'),
    artifactsHost: HOST,
    frameAncestors: [],
    home: { signInUrl: SIGN_IN },
  });

  const response = await app(get('/'));
  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes(`href="${SIGN_IN}"`));
});

test('a brand that already names the kind is not rendered twice', async () => {
  const { handler } = await setup({ brand: 'Left Hook artifacts' });
  const html = await (await handler(get('/', HOST))).text();

  assert.equal((html.match(/Left Hook artifacts/g) ?? []).length > 0, true);
  // The lockup must not append its own "artifacts" span on top of a brand that already says it.
  assert.equal(html.includes('class="kind"'), false);
  assert.equal((html.match(/artifacts<\/p>/g) ?? []).length, 1);
});
