import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { validatePage } from '../src/domain/policy/contract.ts';
import { buildDocument } from '../src/http/openapi.ts';

test('the explainer page is publishable as an artifact', async () => {
  const html = await readFile(new URL('../site/how-it-works.html', import.meta.url), 'utf8');
  const report = validatePage(html);
  assert.ok(report.bytes > 4000 && report.bytes < 512 * 1024);
  assert.match(html, /artifactkit\.dev/);
});

test('the landing page loads nothing from a third party except the docs renderer', async () => {
  const html = await readFile(new URL('../site/index.html', import.meta.url), 'utf8');
  const remote = [...html.matchAll(/(?:src|href)="(https?:\/\/[^"]+)"/g)].map((m) => m[1] ?? '');
  const allowed = ['github.com', 'www.npmjs.com'];
  for (const url of remote) {
    const host = new URL(url).hostname;
    assert.ok(allowed.includes(host), `unexpected remote asset: ${url}`);
  }
});

test('the published OpenAPI document matches the code', async () => {
  const onDisk = JSON.parse(await readFile(new URL('../docs/openapi.json', import.meta.url), 'utf8')) as {
    paths: Record<string, unknown>;
    info: { title: string };
  };
  const built = buildDocument('https://artifactkit.dev') as { paths: Record<string, unknown>; info: { title: string } };
  assert.deepEqual(Object.keys(onDisk.paths).sort(), Object.keys(built.paths).sort());
  assert.equal(onDisk.info.title, built.info.title);
});
