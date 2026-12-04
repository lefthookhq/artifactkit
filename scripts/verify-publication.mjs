import { appendFileSync, writeFileSync, readFileSync } from 'node:fs';
import { checkRelease } from './release-policy.mjs';
import { verifyPublication } from './publication-verification.mjs';

const release = checkRelease(process.cwd(), process.env, ['--packed']);
const before = JSON.parse(readFileSync('release-pack/before-tags.json', 'utf8'));
const { attestations, tags } = await verifyPublication(release, before, { onRetry: console.log });
const receipt = { ...release, attestations, tags, verifiedAt: new Date().toISOString() };
writeFileSync('release-pack/receipt.json', JSON.stringify(receipt, null, 2) + '\n');
const summary = `\nRegistry version and integrity verified. [Provenance attestations](${attestations}).\n`;
appendFileSync('release-pack/RELEASE.md', summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
console.log(JSON.stringify(receipt, null, 2));
