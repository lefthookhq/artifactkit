/**
 * Writes the OpenAPI document to docs/openapi.json so editors, SDK generators and Scalar's CLI can
 * read it without a running server. `npm run openapi`.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { buildDocument } from '../src/http/openapi.ts';

const base = process.env.ARTIFACTKIT_URL ?? 'https://artifactkit.dev';
const document = buildDocument(base);
await mkdir('docs', { recursive: true });
await writeFile('docs/openapi.json', `${JSON.stringify(document, null, 2)}\n`, 'utf8');
console.log(`wrote docs/openapi.json (${Object.keys((document as { paths: object }).paths).length} paths)`);
