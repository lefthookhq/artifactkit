#!/usr/bin/env node
/**
 * artifactkit CLI: the REST API with fewer keystrokes. See `run.ts` for the commands.
 *
 *   npx --package=@artifactkitdev/core artifactkit publish ./report.html --title "Q1 plan"
 *   npx --package=@artifactkitdev/core artifactkit update art_… ./report.html --expected-version 2
 *
 * Environment: ARTIFACTKIT_URL (default http://localhost:8788), ARTIFACTKIT_TOKEN (bearer).
 */

import { readFile, writeFile } from 'node:fs/promises';
import { runCli } from './run.ts';

runCli(process.argv.slice(2), {
  fetch: globalThis.fetch,
  env: process.env,
  readFile: async (path) => {
    const bytes = await readFile(path);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error(`The file ${path} is not valid UTF-8`); }
  },
  writeFile: (path, text) => writeFile(path, text, 'utf8'),
  log: (text) => console.log(text),
}).catch((error: unknown) => {
  console.error(`artifactkit: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
