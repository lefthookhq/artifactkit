import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { PACKAGE, REGISTRY } from './release-policy.mjs';

const response = await fetch(`${REGISTRY}/${PACKAGE.replace('/', '%2f')}`, { signal: AbortSignal.timeout(15_000) });
assert(response.ok || response.status === 404, `Cannot read current dist-tags: ${response.status}`);
const tags = response.ok ? (await response.json())['dist-tags'] : {};
writeFileSync('release-pack/before-tags.json', JSON.stringify(tags ?? {}, null, 2) + '\n');
