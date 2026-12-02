import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArtifactHandler } from '../src/http/handler.ts';
import { mintViewToken, publishArtifact, shareArtifact, viewTokenPayload } from '../src/application/artifacts.ts';
import { memoryHarness, PAGE } from './helpers.ts';

const HOST = 'artifacts.example.com';

async function setup() {
  const harness = await memoryHarness();
  const { meta } = await publishArtifact(harness.deps, { title: 'T', html: PAGE, owner: 'sean' });
  const handler = createArtifactHandler({
    deps: harness.deps,
    artifactsHost: HOST,
    frameAncestors: ['https://admin.example.com'],
    nowSeconds: () => 1_000_000,
  });
  return { ...harness, id: meta.id, handler };
}

const req = (path: string, host = HOST) =>
  new Request(`https://${host}${path}`, { headers: { host } });

test('a valid staff view serves the page with the policy attached', async () => {
  const { deps, id, handler } = await setup();
  const token = await mintViewToken(deps, { id, exp: 1_000_300 });
  const response = await handler(req(`/v/${id}?t=${encodeURIComponent(token)}`));

  assert.equal(response.status, 200);
  assert.equal(await response.text(), PAGE);
  const csp = response.headers.get('content-security-policy') ?? '';
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /frame-ancestors https:\/\/admin\.example\.com/);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
});

test('an expired view token is a 403 with an actionable message', async () => {
  const { deps, id, handler } = await setup();
  const token = await mintViewToken(deps, { id, exp: 999_000 });
  const response = await handler(req(`/v/${id}?t=${encodeURIComponent(token)}`));
  assert.equal(response.status, 403);
  assert.match(await response.text(), /expired/);
});

test('a token minted for one artifact does not open another', async () => {
  const { deps, id, handler } = await setup();
  const other = await publishArtifact(deps, { title: 'Other', html: PAGE, owner: 'sean' });
  const token = await mintViewToken(deps, { id: other.meta.id, exp: 1_000_300 });
  assert.equal((await handler(req(`/v/${id}?t=${encodeURIComponent(token)}`))).status, 403);
});

test('a tampered signature is refused', async () => {
  const { deps, id, handler } = await setup();
  const payload = viewTokenPayload({ id, exp: 1_000_300 });
  const signed = await mintViewToken(deps, { id, exp: 1_000_300 });
  const tampered = signed.replace(/^.*\./, 'deadbeef');
  assert.equal((await handler(req(`/v/${id}?t=${encodeURIComponent(tampered)}`))).status, 403);
  assert.ok(payload.length > 0 && tampered !== signed);
});

test('the handler answers only on the artifacts host', async () => {
  const { deps, id, handler } = await setup();
  const token = await mintViewToken(deps, { id, exp: 1_000_300 });
  const wrongHost = await handler(req(`/v/${id}?t=${encodeURIComponent(token)}`, 'internal-mcp.example.com'));
  assert.equal(wrongHost.status, 404);
});

test('a share link serves top-level and refuses framing', async () => {
  const { deps, id, handler } = await setup();
  const { token } = await shareArtifact(deps, { id, by: 'sean' });
  const response = await handler(req(`/s/${token}`));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(await response.text(), PAGE);
});

test('unknown routes, ids and methods are refused plainly', async () => {
  const { handler } = await setup();
  assert.equal((await handler(req('/'))).status, 404);
  assert.equal((await handler(req('/v/not-an-id'))).status, 404);
  assert.equal((await handler(req('/s/short'))).status, 404);
  const post = await handler(new Request(`https://${HOST}/v/art_0123456789abcdef`, { method: 'POST', headers: { host: HOST } }));
  assert.equal(post.status, 405);
});

test('HEAD returns headers and no body', async () => {
  const { deps, id, handler } = await setup();
  const token = await mintViewToken(deps, { id, exp: 1_000_300 });
  const response = await handler(new Request(`https://${HOST}/v/${id}?t=${encodeURIComponent(token)}`, { method: 'HEAD', headers: { host: HOST } }));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
});

test('comment picker is opt-in on framed staff views, never on raw shares, without changing stored HTML or CSP', async () => {
  const { deps, id } = await setup();
  const handler = createArtifactHandler({ deps, comments: true, artifactsHost: HOST, frameAncestors: ['https://admin.example.com'], nowSeconds: () => 1_000_000 });
  const token = await mintViewToken(deps, { id, exp: 1_000_300 });
  const response = await handler(req(`/v/${id}?t=${encodeURIComponent(token)}`));
  assert.match(await response.text(), /id="artifactkit-comment-picker"/);
  assert.match(response.headers.get('content-security-policy')!, /connect-src 'none'/);
  const shared = await shareArtifact(deps, { id, by: 'sean' });
  assert.equal(await (await handler(req(`/s/${shared.token}`))).text(), PAGE);
  assert.equal(await deps.bodies.get(`${id}/1`), PAGE);
});
