/**
 * The passphrase interstitial for a protected share link. One standalone HTML document, written here,
 * served from our origin: inline CSS, system fonts, no script, no external asset, no fetch. Like the
 * email gate it is NOT an artifact — it never passes through `validatePage` and the artifact's CSP
 * does not apply to it.
 *
 * It shares the gate's CSP on purpose: a form back to itself, inline styles, nothing else, never
 * framed. Both pages are ours, both hold no state, and neither may be clicked through from someone
 * else's page.
 */

import { GATE_CSP } from './gate-page.ts';

/** Re-exported under its own name so the two pages can diverge later without a rename. */
export const PASSPHRASE_CSP = GATE_CSP;

export interface PassphrasePageInput {
  readonly token: string;
  readonly title: string;
  /** Query string to keep on the form action (the embed flag a framing host adds). */
  readonly query?: string;
  /** Shown above the field; the request is re-served with the same page, not a bare error. */
  readonly error?: string;
}

export function renderPassphrasePage(input: PassphrasePageInput): string {
  const title = escape(input.title);
  const action = escape(`/s/${encodeURIComponent(input.token)}${input.query ?? ''}`);
  const error = input.error ? `<p class="error" role="alert">${escape(input.error)}</p>` : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${title} — ArtifactKit</title>
<style>
  :root { --ink:#32132d; --paper:#fdfafd; --berry:#81184f; --grey:#655767; --hairline:#e2d8e4; }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; }
  body {
    background: var(--paper); color: var(--ink);
    font: 16px/1.55 ui-sans-serif, -apple-system, "SF Pro Text", "Segoe UI", Inter, system-ui, sans-serif;
    display: flex; align-items: center; justify-content: center; padding: 2.5rem 1.25rem;
  }
  main { width: 100%; max-width: 30rem; }
  .eyebrow {
    font: 12px/1 ui-monospace, "SF Mono", Menlo, monospace;
    letter-spacing: .08em; text-transform: lowercase; color: var(--grey); margin: 0 0 2rem;
  }
  h1 {
    font-size: clamp(1.55rem, 4.5vw, 2rem); line-height: 1.2; letter-spacing: -0.02em;
    margin: 0 0 .75rem; font-weight: 600; overflow-wrap: anywhere;
  }
  .lede { margin: 0 0 2rem; color: var(--grey); }
  form { margin: 0; }
  label { display: block; font-size: .8rem; font-weight: 600; letter-spacing: .02em; margin: 0 0 .4rem; }
  input[type=password] {
    width: 100%; padding: .8rem .9rem; font: inherit; color: var(--ink); background: #fff;
    border: 1px solid var(--hairline); border-radius: 6px; outline-offset: 2px;
  }
  input[type=password]:focus { border-color: var(--ink); outline: 2px solid var(--hairline); }
  button {
    appearance: none; border: 0; border-radius: 6px; cursor: pointer;
    background: var(--berry); color: var(--paper); font: inherit; font-weight: 600;
    padding: .85rem 1.35rem;
  }
  button:hover { filter: brightness(.94); }
  button:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
  .error {
    margin: 0 0 1.25rem; padding: .7rem .9rem; font-size: .9rem;
    border-left: 2px solid var(--ink); background: #F3F0E8;
  }
  .fine { margin: 2rem 0 0; font-size: .75rem; color: var(--grey); }
</style>
</head>
<body>
<main>
  <p class="eyebrow">artifactkit</p>
  <h1>${title}</h1>
  <p class="lede">This page was shared with a password. Enter it to continue.</p>
  <form method="post" action="${action}">
    ${error}
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password"
           autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="128" required autofocus>
    <button type="submit">Read the artifact</button>
  </form>
  <p class="fine">Ask the sender for the password. It is not stored on your device, and nothing on this page runs a script.</p>
</main>
</body>
</html>`;
}

function escape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}