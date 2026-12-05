#!/usr/bin/env node
/** Regenerates src/browser/compat-shim.generated.ts. Run by `npm run build` and `npm run build:shim`. */
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildShim } from './compat-shim-build.mjs';

const target = fileURLToPath(new URL('../src/browser/compat-shim.generated.ts', import.meta.url));
try {
  const { file, source } = await buildShim();
  await writeFile(target, file, 'utf8');
  console.log(`compat shim: ${source.length} bytes -> src/browser/compat-shim.generated.ts`);
} catch (error) {
  // A consumer installing from git has no esbuild (it is a devDependency chain). The committed file
  // is then the build, and the freshness test is what guards it in this repo.
  if (error?.code === 'ERR_MODULE_NOT_FOUND' && existsSync(target)) {
    console.warn('compat shim: esbuild is not installed; keeping the committed src/browser/compat-shim.generated.ts');
  } else {
    throw error;
  }
}
