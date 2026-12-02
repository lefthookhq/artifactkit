// Exercise the artifact consumers actually install, not just files in this checkout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = process.cwd();
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const scratch = mkdtempSync(join(tmpdir(), 'artifactkit-package-'));
const npm = process.env.npm_execpath;
assert(npm, 'Run through npm run test:package');
const runNpm = (args, cwd) => execFileSync(process.execPath, [npm, ...args, '--cache', join(scratch, 'cache')], { cwd, encoding: 'utf8' });
try {
  const packed = JSON.parse(runNpm(['pack', '--json', '--ignore-scripts', '--pack-destination', scratch], root))[pkg.name];
  const paths = new Set(packed.files.map(({ path }) => path));
  for (const entry of Object.values(pkg.exports)) {
    for (const target of Object.values(entry)) assert(paths.has(target.replace(/^\.\//, '')), `Missing export: ${target}`);
  }
  for (const target of Object.values(pkg.bin)) assert(paths.has(target.replace(/^\.\//, '')), `Missing CLI: ${target}`);
  assert(paths.has('src/domain/index.ts'), 'Source maps must ship their source');
  assert(![...paths].some((path) => path.startsWith('tests/') || path.startsWith('.github/') || path.endsWith('.npmrc')),
    'Internal files leaked into the package');
  const consumer = join(scratch, 'consumer');
  mkdirSync(consumer);
  writeFileSync(join(consumer, 'package.json'), '{"private":true,"type":"module"}\n');
  runNpm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', join(scratch, packed.filename)], consumer);
  const imports = Object.keys(pkg.exports).map((path) => path === '.' ? pkg.name : pkg.name + path.slice(1));
  const smoke = imports.map((path) => `await import(${JSON.stringify(path)});`).join('\n');
  writeFileSync(join(consumer, 'smoke.mjs'), smoke);
  execFileSync(process.execPath, ['smoke.mjs'], { cwd: consumer, stdio: 'inherit' });
  // NodeNext resolves each public .d.ts from the installed package as well.
  writeFileSync(join(consumer, 'smoke.ts'), imports.map((path, i) => `import type * as Entry${i} from ${JSON.stringify(path)};`).join('\n'));
  execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--module', 'NodeNext',
    '--moduleResolution', 'NodeNext', '--target', 'ES2023', '--skipLibCheck', 'false',
    '--typeRoots', resolve('node_modules/@types'), 'smoke.ts'], { cwd: consumer, stdio: 'inherit' });
  const help = execFileSync(process.execPath, [join(consumer, 'node_modules', pkg.name, 'dist/cli/index.js'), '--help'], { encoding: 'utf8' });
  assert(help.includes('Usage:') && help.includes('artifactkit publish'), 'Installed CLI help is broken');
  console.log(`Packed consumer verified: ${imports.length} JS/type exports and artifactkit CLI (${packed.size} bytes).`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
