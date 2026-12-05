import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webCryptoSigner } from '../src/adapters/runtime/web.ts';
import { mintViewToken, publishArtifact, serveArtifact, shareArtifact, viewTokenPayload } from '../src/application/artifacts.ts';
import { PAGE, memoryHarness } from './helpers.ts';

const SECRET = 'webcrypto-runtime-secret-for-tests';
const options = { frameAncestors: [], nowSeconds: 0, viewTokenTtl: 0 };

test('guest view tokens mint and verify where there is no global Buffer', async () => {
  const base = (await memoryHarness()).deps;
  const deps = { ...base, runtime: { ...base.runtime, signer: await webCryptoSigner(SECRET) } };
  const { meta } = await publishArtifact(deps, { owner: 'owner', title: 'Edge', html: PAGE });
  const { token } = await shareArtifact(deps, { id: meta.id, by: 'owner' });
  // Non-ASCII on purpose: UTF-8 must survive the round trip, not just ASCII.
  const share = { token, accessRev: null, viewerKey: 'viewer-é✓', visitId: 'visit-1' };

  const wire = viewTokenPayload({ id: meta.id, exp: 9999999999, share });
  const expected = `v2.${meta.id}.9999999999.${Buffer.from(JSON.stringify(share)).toString('base64url')}`;

  const realBuffer = globalThis.Buffer;
  let minted: string;
  let payload: string;
  let html: string;
  try {
    // @ts-expect-error simulating a WebCrypto runtime (Workers, Deno, browsers) that has no Buffer
    delete globalThis.Buffer;
    assert.equal(typeof globalThis.Buffer, 'undefined');
    payload = viewTokenPayload({ id: meta.id, exp: 9999999999, share });
    minted = await mintViewToken(deps, { id: meta.id, exp: 9999999999, share });
    html = (await serveArtifact(deps, { kind: 'view', id: meta.id, token: minted }, options)).html;
  } finally {
    globalThis.Buffer = realBuffer;
  }

  assert.equal(payload, expected, 'wire format is byte-identical to the Buffer encoding');
  assert.equal(wire, expected);
  assert.match(html, /Hello/);
});
