/**
 * The root page. One standalone HTML document, written here and served from our origin: inline CSS,
 * system fonts, no script, no external asset, no fetch. It is NOT an artifact — it never passes
 * through `validatePage`, and the artifact's CSP and sandbox do not apply to it.
 *
 * It is a lost-and-found page, not marketing: what this host is, what a share link looks like, where
 * to sign in, and the one surprise (a page here cannot reach the network). The only orange element
 * is the sign-in button (docs/brand.md: orange is a 10% colour).
 */

export const HOME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

/** The project's own front door. A deployment may point `docsUrl` at its own documentation. */
export const DEFAULT_DOCS_URL = 'https://artifactkit.dev';
export const REPO_URL = 'https://github.com/lefthookhq/artifactkit';

export interface HomePageInput {
  /** The deployment's name, if it has one. Absent means the page says "artifacts" generically. */
  readonly brand?: string;
  readonly signInUrl?: string;
  readonly dashboardUrl?: string;
  readonly docsUrl?: string;
  readonly supportEmail?: string;
}

export function renderHomePage(input: HomePageInput): string {
  const brand = input.brand?.trim() || undefined;
  const name = escape(brand ?? 'artifacts');
  const title = escape(brand ? `${brand}: pages agents wrote` : 'artifacts: pages agents wrote');
  const docs = escape(input.docsUrl?.trim() || DEFAULT_DOCS_URL);
  const signIn = input.signInUrl?.trim() || undefined;
  const dashboard = input.dashboardUrl?.trim() || undefined;
  const support = input.supportEmail?.trim() || undefined;

  // The two-word lockup (docs/brand.md) is `brand` + the kind. A deployment that already names the
  // kind — "Left Hook artifacts" — must not render it twice.
  const named = brand ?? '';
  const lockup = brand
    ? `${name}${/artifacts$/i.test(named.trim()) ? '' : ' <span class="kind">artifacts</span>'}`
    : name;
  const signInButton = signIn ? `<a class="cta" href="${escape(signIn)}">Sign in</a>` : '';
  const signInHint = signIn
    ? '<p>Sign in from the top right of this page to publish, update and share your own.</p>'
    : '<p>Sign-in is not configured on this host. Ask whoever runs it for access.</p>';
  const dashboardLink = dashboard
    ? `<p><a href="${escape(dashboard)}">Open your dashboard</a> for everything you have published.</p>`
    : '';
  const supportLine = support
    ? `<p>Need help? <a href="mailto:${escape(support)}">Email support</a>.</p>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="description" content="A host for self-contained HTML pages written by agents. A share link always opens the current version.">
<title>${title}</title>
<style>
  :root { --ink:#141413; --paper:#FAF9F5; --orange:#FF5E00; --grey:#6B6862; --hairline:#E7E4DC; --surface:#FFFFFF; }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; }
  body {
    background: var(--paper); color: var(--ink);
    font: 16px/1.6 ui-sans-serif, -apple-system, "SF Pro Text", "Segoe UI", Inter, system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  a { color: var(--ink); text-decoration: underline; text-underline-offset: 3px; text-decoration-thickness: 1px; }
  a:hover { color: #3A3833; }
  a:focus-visible { outline: 2px solid var(--ink); outline-offset: 3px; border-radius: 2px; }
  .shell { width: 100%; max-width: 44rem; margin: 0 auto; padding: 0 1.5rem; }
  .skip {
    position: absolute; left: -9999px; top: 0; background: var(--ink); color: var(--paper);
    padding: .6rem .9rem; z-index: 2;
  }
  .skip:focus { left: 1rem; top: 1rem; }
  .bar { border-bottom: 1px solid var(--hairline); }
  .bar .shell { display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap; padding-top: 1.35rem; padding-bottom: 1.35rem; }
  .lockup { margin: 0; overflow-wrap: anywhere; min-width: 0; font-weight: 600; font-size: 1.05rem; letter-spacing: -0.01em; }
  .lockup .kind { color: var(--grey); font-weight: 500; }
  .cta {
    flex: none; display: inline-block; background: var(--orange); color: var(--ink);
    padding: .75rem .95rem; min-height: 44px; border-radius: 6px; font-size: .9rem; font-weight: 600;
    text-decoration: none; line-height: 1.2;
  }
  .cta:hover { filter: brightness(.94); color: var(--ink); }
  main { padding: 3.5rem 0 4rem; }
  h1 {
    margin: 0 0 1rem; max-width: 20ch; font-size: clamp(1.8rem, 5vw, 2.6rem);
    line-height: 1.14; letter-spacing: -0.025em; font-weight: 650;
  }
  .lede { margin: 0 0 3rem; max-width: 58ch; color: var(--grey); font-size: 1.05rem; }
  section { margin: 0 0 2.5rem; }
  section:last-of-type { margin-bottom: 0; }
  h2 { margin: 0 0 .6rem; font-size: 1.05rem; line-height: 1.3; letter-spacing: -0.01em; font-weight: 600; }
  p { margin: 0 0 .8rem; max-width: 62ch; }
  p:last-child { margin-bottom: 0; }
  code {
    font: .88em ui-monospace, "SF Mono", Menlo, monospace;
    background: #F1EFE8; border: 1px solid var(--hairline); border-radius: 4px; padding: .08em .34em;
    overflow-wrap: anywhere;
  }
  footer { border-top: 1px solid var(--hairline); }
  footer .shell { display: flex; flex-wrap: wrap; gap: .4rem 1.35rem; padding-top: 1.4rem; padding-bottom: 2.4rem; font-size: .875rem; color: var(--grey); }
  footer a { color: var(--grey); }
  footer a:hover { color: var(--ink); }
</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="bar">
  <div class="shell">
    <p class="lockup">${lockup}</p>
    ${signInButton}
  </div>
</header>
<main id="main">
  <div class="shell">
    <h1>Pages agents wrote, published here.</h1>
    <p class="lede">This host is where self-contained HTML pages written by agents are published and
    served. The software running it is artifactkit, an open-source kit you can host yourself.</p>

    <section aria-labelledby="shared">
      <h2 id="shared">You were probably shared a link</h2>
      <p>A share link looks like <code>/s/</code> followed by 43 letters, digits, <code>-</code> and
      <code>_</code>.</p>
      <p>It opens the page's current version. If a link no longer opens, it may have expired, been
      revoked, or require access from whoever shared it.</p>
    </section>

    <section aria-labelledby="own">
      <h2 id="own">Looking for your own pages?</h2>
      ${signInHint}
      ${dashboardLink}
      ${supportLine}
    </section>

    <section aria-labelledby="limits">
      <h2 id="limits">What a page can and cannot do here</h2>
      <p>A page can run its own inline scripts and draw anything it carries inside the file; a
      library may load from a small allowlist of CDNs. It cannot make its own network requests or
      read this host's cookies or storage: <code>connect-src 'none'</code> is enforced, and the page
      runs in a sandbox on an opaque origin. When enabled by the host, approved capabilities
      can provide controlled access to features such as saved state and comments.</p>
    </section>
  </div>
</main>
<footer>
  <div class="shell">
    <a href="${docs}">Documentation</a>
    <a href="${REPO_URL}">artifactkit on GitHub</a>
  </div>
</footer>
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
