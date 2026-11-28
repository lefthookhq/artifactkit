/**
 * The Content-Security-Policy for an artifact document, derived from the same Limits the validator
 * uses. This is the enforcement half of the page contract.
 */

import type { Limits } from './contract.ts';

export interface CspOptions {
  readonly limits: Limits;
  /** Origins allowed to frame the document. Empty means `'none'`. */
  readonly frameAncestors?: readonly string[];
}

export function artifactCsp(options: CspOptions): string {
  const { limits } = options;
  const https = (hosts: readonly string[]) => hosts.map((h) => `https://${h}`).join(' ');
  const frameAncestors = options.frameAncestors?.length ? options.frameAncestors.join(' ') : "'none'";
  return [
    "default-src 'none'",
    // Every script on the page is the author's own; the boundary is the sandbox plus connect-src.
    `script-src 'unsafe-inline' 'unsafe-eval' ${https(limits.scriptHosts)}`,
    `style-src 'unsafe-inline' ${https(limits.styleHosts)}`,
    `font-src data: ${https(limits.fontHosts)}`,
    'img-src data: blob:',
    'media-src data: blob:',
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    `frame-ancestors ${frameAncestors}`,
    'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads',
  ].join('; ');
}

/** Error pages get nothing at all: no script, no frame, no navigation. */
export const ERROR_PAGE_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox";
