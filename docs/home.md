# The home page

`GET /` used to be a 404 on an artifacts host. That was the wrong answer for the two people who
actually arrive there: someone who was shared an artifact and lost the link, and someone looking for
where to sign in. The home page is a small, optional lost-and-found document that answers both.

It is off unless configured, so a deployment that does not want it behaves exactly as before.

## What it is

```
GET /   →  the home page (200)
GET /anything-else  →  unchanged: share links, staff views, or the existing 404
```

One self-contained HTML document written by artifactkit, served from the deployment's own origin. It
has inline CSS, system fonts, no script, no external asset and no fetch. It is **not** an artifact:
it never goes through `validatePage`, and the artifact CSP and sandbox do not apply to it. Its own
response carries:

```
Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'
Cache-Control: public, max-age=300
X-Frame-Options: DENY
```

`Vary` is not set. `HEAD` returns the same headers with no body; methods other than `GET`/`HEAD` are
`405`, as they are everywhere else on this handler.

The page answers, in order:

1. what this host is — a place where self-contained pages agents wrote are published, built on the
   open-source artifactkit project;
2. that you were probably shared a link, what `/s/…` looks like, and that it always opens the
   page's current version (subject to its access and expiry settings);
3. where to sign in (top right, and optionally a dashboard link);
4. what a page can and cannot do here — no network requests of its own, no cookies or storage from
   the host, because `connect-src 'none'` and an opaque-origin sandbox are enforced;
5. links to the documentation and the public repository.

It is deliberately not a marketing page: no claim it cannot keep, no fake UI, no form.

## Enable it

```ts
import { createArtifactHandler } from '@artifactkitdev/core/http';

const handler = createArtifactHandler({
  deps,
  artifactsHost: env.ARTIFACTS_HOST,
  frameAncestors: [],
  home: {
    signInUrl: 'https://id.example.com/sign-in',
    dashboardUrl: 'https://artifacts.example.com/dashboard', // optional
  },
});
```

`home: {}` also turns the page on. Omitting `home`, or setting `home: { enabled: false }`, restores
the old 404 exactly. A request to a host this handler does not own is still a 404, home page or not.

| option | default | meaning |
|---|---|---|
| `enabled` | on when `home` is present | `false` restores the old 404 at `/` |
| `brand` | `"artifacts"` | the deployment's name, used in the lockup and title |
| `signInUrl` | none | **the one thing to set per deployment**; the sign-in button top right |
| `dashboardUrl` | none | optional second link under "Looking for your own pages?" |
| `docsUrl` | `https://artifactkit.dev` | where "Documentation" points |
| `supportEmail` | none | optional address rendered as an "Email support" mailto link |

### The one thing to set

Set `signInUrl`. Without it the page still works, but the sign-in section says sign-in is not
configured on this host instead of inventing a destination. `docsUrl` already has the project's
public default; the repository link is fixed to the public artifactkit repository.

### No deployment names in the kit

This is a public repository. The home page never contains a private hostname, an internal service
name, or a company name used as a default. `brand` is the only place a deployment names itself, and
when it is unset the page says "artifacts" generically. The two links a reader must reach — sign-in
and dashboard — are configuration, not constants.

## What it is not

- Not an artifact: it does not pass through the page validator and is not sandboxed.
- Not a login: it never reads a cookie, holds a session, or lists artifacts. It only links to the
  sign-in and dashboard you configure.
- Not a catch-all: only the exact path `/` is served. Unknown paths keep their current behaviour.
