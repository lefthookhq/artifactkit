/**
 * Fragment normalizer: the explicit, opt-in step that turns the HTML fragment an agent usually writes
 * (a `<title>`, a `<style>`, some markup, a `<script>`; no doctype) into the one complete document the
 * page contract requires. `validatePage` stays strict; this is a separate step a publisher chooses.
 *
 * The skeleton is the one Claude documents for self-publishing pages:
 *
 *   <!doctype html><html><head><meta charset="utf-8">
 *   <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
 *   [<title>…</title>]<style>RESET</style></head><body> FRAGMENT </body></html>
 *
 * Rules that keep it safe to run on anything:
 *  - It is idempotent. Anything the validator would already accept as a complete document (the same
 *    `isCompleteDocument` test) is returned byte for byte, so normalizing a normalized page is a no-op.
 *  - It refuses nothing. Empty input comes back unchanged for `validatePage` to reject in its own words.
 *  - It only moves a `<title>` (first top-level one; a `<title>` inside a script string or comment is
 *    not one) out of the body and into `<head>`, where the contract's title lives. Everything else is
 *    the author's markup, untouched.
 */

import { isCompleteDocument } from './contract.ts';
import { scanTags } from './html-scan.ts';

/**
 * The reset Claude's skeleton ships with, kept minimal on purpose: border-box sizing and a zero body
 * margin so a fragment sized for a full viewport is not offset by the UA stylesheet. It deliberately
 * sets no colours or fonts; the author's own `<style>` decides those.
 */
export const FRAGMENT_RESET = '*,*::before,*::after{box-sizing:border-box}html,body{margin:0}';

export interface NormalizedFragment {
  readonly html: string;
  /** False when the input was already a complete document (or empty) and was returned unchanged. */
  readonly wrapped: boolean;
  /** The `<title>` markup that was lifted into `<head>`, or null. */
  readonly title: string | null;
}

export function normalizeFragmentDetailed(input: string): NormalizedFragment {
  if (typeof input !== 'string' || input.trim().length === 0 || isCompleteDocument(input)) {
    return { html: input, wrapped: false, title: null };
  }

  let body = input;
  let title: string | null = null;
  const tags = scanTags(input);
  const open = tags.find((t) => t.name === 'title' && !t.closing);
  if (open) {
    const close = tags.find((t) => t.name === 'title' && t.closing && t.start >= open.end);
    if (close) {
      title = input.slice(open.start, close.end);
      body = input.slice(0, open.start) + input.slice(close.end);
    }
  }

  const html =
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    (title ?? '') +
    `<style>${FRAGMENT_RESET}</style></head><body>` +
    body.trim() +
    '</body></html>';
  return { html, wrapped: true, title };
}

export function normalizeFragment(input: string): string {
  return normalizeFragmentDetailed(input).html;
}
