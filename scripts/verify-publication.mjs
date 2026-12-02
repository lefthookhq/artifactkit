import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync, readFileSync } from 'node:fs';
import { checkRelease, REGISTRY } from './release-policy.mjs';

const release = checkRelease(process.cwd(), process.env, ['--packed']);
let metadata;
// Publication may take a few seconds to reach registry reads. Never retry a write here.
for (let attempt = 0; attempt < 6; attempt++) {
  const response = await fetch(`${REGISTRY}/${release.name.replace('/', '%2f')}/${release.version}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (response.ok) {
    metadata = await response.json();
    if (metadata.dist?.attestations?.url) break;
  } else assert([404, 429, 502, 503, 504].includes(response.status), `Unexpected registry status: ${response.status}`);
  if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 5_000));
}
assert.equal(metadata?.version, release.version, 'Published version could not be read back');
assert.equal(metadata.dist?.integrity, release.integrity, 'Registry integrity differs from the approved tarball');
assert(metadata.dist?.attestations?.url, 'Publication lacks provenance attestations');
const attestations = new URL(metadata.dist.attestations.url);
assert.equal(attestations.origin, REGISTRY, 'Unexpected attestation host');
const response = await fetch(`${REGISTRY}/${release.name.replace('/', '%2f')}`, { signal: AbortSignal.timeout(15_000) });
assert(response.ok, `Cannot verify dist-tags: ${response.status}`);
const tags = (await response.json())['dist-tags'];
assert.equal(tags[release.channel], release.version, 'Release dist-tag did not advance to the approved version');
if (release.channel === 'next') {
  const before = JSON.parse(readFileSync('release-pack/before-tags.json', 'utf8'));
  assert.equal(tags.latest ?? null, before.latest ?? null, 'A next release must leave latest unchanged');
  assert(!tags.latest?.includes('-'), 'latest must not point to a prerelease');
}
const receipt = { ...release, attestations: attestations.href, tags, verifiedAt: new Date().toISOString() };
writeFileSync('release-pack/receipt.json', JSON.stringify(receipt, null, 2) + '\n');
const summary = `\nRegistry version and integrity verified. [Provenance attestations](${attestations.href}).\n`;
appendFileSync('release-pack/RELEASE.md', summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
console.log(JSON.stringify(receipt, null, 2));
