/**
 * The interstitial. One standalone HTML document, written here, served from our origin: inline CSS,
 * system fonts, no script, no external asset, no fetch. It is NOT an artifact — it never passes
 * through `validatePage` and the artifact's CSP does not apply to it.
 *
 * The only orange element is the button (assets/brand.md: orange is a 10% colour). Progressively
 * honest without script: a plain form POST, a required email field, and `type="email"` only as a
 * courtesy — the server validates.
 */

export const GATE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

export const DEFAULT_CONSENT =
  'We’ll use your email to follow up about this artifact. Nothing else, and no list-sharing.';

export interface GatePageInput {
  readonly token: string;
  readonly title: string;
  readonly consent?: string;
  /** Shown above the field; the request is re-served with the same page, not a bare error. */
  readonly error?: string;
}

export function renderGatePage(input: GatePageInput): string {
  const title = escape(input.title);
  const action = escape(`/s/${encodeURIComponent(input.token)}`);
  const consent = escape(input.consent ?? DEFAULT_CONSENT);
  const error = input.error
    ? `<p class="error" role="alert">${escape(input.error)}</p>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${title} — artifactkit</title>
<style>
  :root { --ink:#141413; --paper:#FAF9F5; --orange:#FF5E00; --grey:#6B6862; --hairline:#E7E4DC; }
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
  input[type=email] {
    width: 100%; padding: .8rem .9rem; font: inherit; color: var(--ink); background: #fff;
    border: 1px solid var(--hairline); border-radius: 6px; outline-offset: 2px;
  }
  input[type=email]:focus { border-color: var(--ink); outline: 2px solid var(--hairline); }
  .consent { margin: 1rem 0 1.5rem; font-size: .875rem; color: var(--grey); }
  button {
    appearance: none; border: 0; border-radius: 6px; cursor: pointer;
    background: var(--orange); color: var(--paper); font: inherit; font-weight: 600;
    padding: .85rem 1.35rem;
  }
  button:hover { filter: brightness(.94); }
  button:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
  .error {
    margin: 0 0 1.25rem; padding: .7rem .9rem; font-size: .9rem;
    border-left: 2px solid var(--ink); background: #F3F0E8;
  }
  .fine { margin: 2rem 0 0; font-size: .75rem; color: var(--grey); }
  .hp { position: absolute; left: -9999px; width: 1px; height: 1px; overflow: hidden; }
</style>
</head>
<body>
<main>
  <p class="eyebrow">artifactkit</p>
  <h1>${title}</h1>
  <p class="lede">This page was shared privately. Leave an email and it opens.</p>
  <form method="post" action="${action}">
    ${error}
    <label for="email">Your email</label>
    <input id="email" name="email" type="email" inputmode="email" autocomplete="email"
           spellcheck="false" maxlength="254" required>
    <div class="hp" aria-hidden="true">
      <label for="website">Website</label>
      <input id="website" name="website" type="text" tabindex="-1" autocomplete="off">
    </div>
    <p class="consent">${consent}</p>
    <button type="submit">Read the artifact</button>
  </form>
  <p class="fine">No account, no scripts on this page, nothing to install.</p>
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
