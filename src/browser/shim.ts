/**
 * Serve-time injection of the capability shim (ADR 0005 section 8).
 *
 * The page contract is network-less and the chrome is the only broker, so a page that declares
 * `capabilities` needs `claude.use` installed BEFORE its own script runs. The handler does that here,
 * the same way it installs the comment picker: the stored HTML is never changed, only the bytes sent.
 *
 *  - A page that declares nothing is served byte for byte as stored.
 *  - The script is a constant built at build time (`compat-shim.generated.ts`): no network, no `src`.
 *  - It goes in as the FIRST thing in `<head>`, found with a scanner that is not fooled by a `<head>`
 *    inside a comment, a script string or a textarea; with no head, straight after `<html>`; with no
 *    `<html>`, straight after the doctype (never before it: that would flip the page into quirks mode).
 *  - Injection is idempotent: a real `<script data-artifactkit-shim>` already present is left alone, and
 *    the script itself refuses to install twice.
 *
 * CSP: the contract's `script-src` already carries `'unsafe-inline'` (built from the same Limits as the
 * validator), so the shim needs no change to it, and adding a nonce or hash would actually BREAK the
 * author's own inline scripts (a hash or nonce makes browsers ignore `'unsafe-inline'`). `allowShimInCsp`
 * therefore adds the shim's hash only for a policy that lacks `'unsafe-inline'`.
 */

import { CONTRACT } from '../domain/capability/registry.ts';
import { scanTags } from '../domain/policy/html-scan.ts';
import { COMPAT_SHIM_CSP_HASH, COMPAT_SHIM_HASH, COMPAT_SHIM_SOURCE } from './compat-shim.generated.ts';

export { COMPAT_SHIM_SOURCE };

/** Versioned with the contract pin: a change to the contract or to the shim's text changes this. */
export const COMPAT_SHIM_VERSION = `${CONTRACT}+${COMPAT_SHIM_HASH.slice(0, 12)}`;

export const SHIM_MARKER_ATTR = 'data-artifactkit-shim';

export const compatShimTag = (): string => `<script ${SHIM_MARKER_ATTR}="${COMPAT_SHIM_VERSION}">${COMPAT_SHIM_SOURCE}</script>`;

const MARKER = new RegExp(`\\s${SHIM_MARKER_ATTR}(?=[\\s=>/])`, 'i');

/** True when a real (top-level, not commented or quoted) shim script is already in the page. */
export function hasCompatShim(html: string): boolean {
  return scanTags(html).some((t) => t.name === 'script' && !t.closing && MARKER.test(html.slice(t.start, t.end)));
}

export function injectCompatShim(html: string): string {
  if (hasCompatShim(html)) return html;
  const tag = compatShimTag();
  const tags = scanTags(html);
  const firstBody = tags.find((t) => t.name === 'body' && !t.closing);
  // A `<head>` after the body began is not a head: the parser ignores it, so inserting after it would too.
  const head = tags.find((t) => t.name === 'head' && !t.closing && (!firstBody || t.start < firstBody.start));
  const htmlTag = tags.find((t) => t.name === 'html' && !t.closing && (!firstBody || t.start < firstBody.start));
  const doctype = tags.find((t) => t.name === '!doctype');
  const at = head?.end ?? htmlTag?.end ?? doctype?.end ?? (html.startsWith('﻿') ? 1 : 0);
  return html.slice(0, at) + tag + html.slice(at);
}

/** Add the shim's hash to `script-src` only when the policy would otherwise block it. */
export function allowShimInCsp(csp: string): string {
  return csp
    .split(';')
    .map((directive) => {
      const trimmed = directive.trim();
      if (!/^script-src(\s|$)/.test(trimmed)) return directive;
      if (trimmed.includes("'unsafe-inline'") || trimmed.includes(`'${COMPAT_SHIM_CSP_HASH}'`)) return directive;
      return `${directive} '${COMPAT_SHIM_CSP_HASH}'`;
    })
    .join(';');
}
