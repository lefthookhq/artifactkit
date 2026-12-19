import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPolicy, formatFindings, scanText, scanFiles, scanTarball, packedPaths } from '../scripts/check-identifiers.mjs';

const policy = loadPolicy();
const ids = (path, text) => scanText(path, text, policy).map((finding) => finding.id).sort();

test('the current published tree passes the guard', () => {
  const paths = packedPaths();
  assert(paths.includes('package.json') && paths.some((path) => path.startsWith('src/')), 'pack listing looks wrong');
  assert.deepEqual(scanFiles(process.cwd(), paths, policy), []);
});

test('each denylist category fails on a seeded file', () => {
  const seeds = {
    'company-name': 'const label = "Left Hook artifacts";',
    'company-host': 'fetch("https://app.lefthook.co/x")',
    'company-org': 'see github.com/lefthookhq/internal-tools',
    'company-slug': 'const dir = "lefthook-internal";',
    'maintainer-handle': '// ask @seanspeaks',
    'person-name': '// Sean Matthews wrote this',
    'netlify-host': 'const base = "https://my-project.netlify.app";',
    'fly-host': 'const base = "https://my-app.fly.dev/mcp";',
    'supabase-host': 'const url = "https://abcdefghij.supabase.co";',
    'secret-live-key': 'const key = "sk_live_' + '4eC39HqLyjWDarjtT1zdp7dc";',
    'secret-token': 'const t = "ghp_' + 'a'.repeat(30) + '";',
    'secret-private-key': '-----BEGIN RSA PRIVATE KEY-----',
  };
  for (const [id, text] of Object.entries(seeds)) {
    assert(ids('src/seed.ts', text).includes(id), `${id} was not flagged`);
  }
});

test('emails must use example domains, localhost or an explicit exception', () => {
  assert.deepEqual(ids('src/a.ts', 'a@example.com b@docs.example.org c@localhost.example.net'), []);
  assert.deepEqual(ids('src/a.ts', 'person@gmail.com'), ['email']);
  assert.deepEqual(ids('src/a.ts', 'ops@acme-corp.io'), ['email']);
  assert.deepEqual(ids('src/a.ts', 'npm@12.2.3 and @types/node'), []);
});

test('exceptions are per file and per pattern', () => {
  assert.deepEqual(ids('package.json', '"author": "Left Hook (https://lefthook.com)"'), []);
  assert.deepEqual(ids('src/other.ts', '"author": "Left Hook (https://lefthook.com)"').sort(), ['company-host', 'company-name']);
  // Same file, different text: the exception covers only the named context.
  assert.deepEqual(ids('package.json', '"description": "Left Hook internal"'), ['company-name']);
  assert.deepEqual(ids('README.md', 'MIT · © Left Hook'), []);
  assert.deepEqual(ids('README.md', 'Ask Left Hook for the staging box'), ['company-name']);
  assert.deepEqual(ids('src/http/home-page.ts', "'https://github.com/lefthookhq/artifactkit'"), []);
  assert.deepEqual(ids('src/http/home-page.ts', "'https://github.com/lefthookhq/private-repo'"), ['company-org']);
  assert.deepEqual(ids('LICENSE', 'MIT License\n\nCopyright (c) 2026 Left Hook\n\nPermission is hereby granted'), []);
  assert.deepEqual(ids('docs/notes.md', 'Copyright (c) 2026 Left Hook'), ['company-name']);
  assert.deepEqual(ids('LICENSE', 'Copyright (c) 2026 Left Hook Labs'), ['company-name']);
  assert.deepEqual(ids('LICENSE', 'Copyright (c) 2026 Sean Matthews'), ['person-name']);
  assert.deepEqual(ids('LICENSE', 'Copyright (c) 2026 Left Hook\nLeft Hook internal'), ['company-name']);
});

test('an exception never covers a nearby denied occurrence', () => {
  assert.deepEqual(ids('README.md', '© Left Hook\nLeft Hook internal'), ['company-name']);
  assert.deepEqual(ids('package.json', '"author": "Left Hook (https://lefthook.com)", "x": "Left Hook"'), ['company-name']);
  assert.deepEqual(ids('src/http/home-page.ts', "'https://github.com/lefthookhq/artifactkit' lefthookhq/secret"), ['company-org']);
});

test('credential-shaped findings are redacted in the output', () => {
  const secret = 'sk_live_' + '4eC39HqLyjWDarjtT1zdp7dc';
  const [finding] = scanText('src/seed.ts', `const a = 1;\nconst key = "${secret}";`, policy);
  assert.equal(finding.id, 'secret-live-key');
  assert.equal(finding.line, 2);
  assert(!JSON.stringify(finding).includes(secret) && !JSON.stringify(finding).includes('4eC39'));
  assert(!formatFindings([finding]).includes('4eC39'));
});

test('a malformed policy is rejected', () => {
  const write = (body) => {
    const dir = mkdtempSync(join(tmpdir(), 'artifactkit-policy-'));
    const path = join(dir, 'policy.json');
    writeFileSync(path, JSON.stringify(body));
    return path;
  };
  const base = { allowedEmailDomains: [], allowedEmails: [], patterns: [{ id: 'x', regex: 'x', reason: 'r' }] };
  assert.throws(() => loadPolicy(write({ ...base, allow: [{ files: ['a'], pattern: 'x', reason: '' }] })), /reason/);
  assert.throws(() => loadPolicy(write({ ...base, allow: [{ files: ['a'], pattern: 'nope', reason: 'r' }] })), /unknown pattern/);
  assert.throws(() => loadPolicy(write({ ...base, allow: [{ pattern: 'x', reason: 'r' }] })), /files/);
});

test('a packed tarball with a seeded bad file fails and a clean one passes', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'artifactkit-guard-'));
  try {
    const pack = (name, files) => {
      const dir = join(scratch, name, 'package');
      mkdirSync(dir, { recursive: true });
      for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
      const tarball = join(scratch, `${name}.tgz`);
      execFileSync('tar', ['-czf', tarball, '-C', join(scratch, name), 'package']);
      return tarball;
    };
    const clean = scanTarball(pack('clean', { 'index.js': 'export const mail = "a@example.com";\n' }), policy);
    assert.deepEqual(clean.findings, []);
    const dirty = scanTarball(pack('dirty', { 'index.js': 'export const host = "https://x.netlify.app";\n' }), policy);
    assert.deepEqual(dirty.findings.map((finding) => finding.id), ['netlify-host']);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
