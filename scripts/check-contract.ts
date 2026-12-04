/**
 * Type-check our page-side shim against Anthropic's published runtime typings (ADR 0007).
 *
 *   ARTIFACTKIT_CONTRACT_DIR=/path/to/claude-contract/0.2.75 npm run check:contract
 *
 * The directory holds `claude.d.ts`, `db.d.ts`, `user.d.ts`, `artifact.d.ts`, `self.d.ts`,
 * `comments.d.ts`, `permissions.d.ts`, `downloads.d.ts`, `assets.d.ts` and `files.d.ts`. They are an out-of-tree fixture: not
 * vendored, not committed. With the variable unset (or the directory missing) this prints why and exits
 * 0, so CI and contributors without the files are not blocked, and nobody reads a skip as a pass.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const FILES = ['claude', 'db', 'user', 'artifact', 'self', 'comments', 'permissions', 'downloads', 'assets', 'files'].map((name) => `${name}.d.ts`);

FILES.push('room.d.ts', 'sample.d.ts', 'mcp.d.ts', 'dictation.d.ts');

const dir = process.env.ARTIFACTKIT_CONTRACT_DIR;
if (!dir || !existsSync(dir)) {
  console.log(`check:contract SKIPPED: set ARTIFACTKIT_CONTRACT_DIR to the Claude contract typings (${FILES.join(', ')}). Nothing was checked.`);
  process.exit(0);
}
const missing = FILES.filter((f) => !existsSync(join(dir, f)));
if (missing.length > 0) {
  console.error(`check:contract FAILED: ${dir} is missing ${missing.join(', ')}`);
  process.exit(1);
}

const root = resolve(import.meta.dirname, '..');
const scratch = mkdtempSync(join(tmpdir(), 'artifactkit-contract-'));
try {
  const config = join(scratch, 'tsconfig.json');
  writeFileSync(
    config,
    JSON.stringify({
      compilerOptions: {
        target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext', lib: ['ES2023', 'DOM'],
        strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, verbatimModuleSyntax: true,
        allowImportingTsExtensions: true, noEmit: true, skipLibCheck: false, types: ['node'],
        typeRoots: [join(root, 'node_modules/@types')],
      },
      files: [join(root, 'scripts/contract-fixture.ts'), ...FILES.map((f) => join(dir, f))],
    }),
  );
  const result = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', config], { encoding: 'utf8' });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status === 0) console.log(`check:contract OK: the page-side shim satisfies ${FILES.length} contract files in ${dir}`);
  process.exit(result.status ?? 1);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
