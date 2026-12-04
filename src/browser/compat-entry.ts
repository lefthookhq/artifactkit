/**
 * The entry point the serve-time shim is bundled from. It is never imported by application code: the
 * build script (`scripts/compat-shim-build.mjs`) turns it into one self-contained string.
 *
 * Two situations, decided once at load:
 *  - framed by a viewer chrome (`window.parent !== window`): install the real shim, which talks to the
 *    chrome over `artifactkit.cap`;
 *  - the top-level document (a raw share link, no chrome to answer): `claude.use()` resolves `null` at
 *    once. The alternative is the 10 s bridge timeout on every call, for a reply that cannot come.
 * Both are idempotent: a page that somehow gets two copies keeps the first.
 */

import { installClaudeCompat } from './compat.ts';

const view = globalThis as unknown as Window & typeof globalThis & { __artifactkitCompat?: boolean };

if (!view.__artifactkitCompat) {
  Object.defineProperty(view, '__artifactkitCompat', { value: true, enumerable: false });
  if (view.parent === view) {
    Object.defineProperty(view, 'claude', {
      value: Object.freeze({ use: (): Promise<null> => Promise.resolve(null) }),
      writable: false,
      configurable: true,
      enumerable: true,
    });
  } else {
    installClaudeCompat();
  }
}
