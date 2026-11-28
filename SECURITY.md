# Security

## Reporting

Email `security@lefthook.com` — or open a private advisory on this repository. Please do not open a
public issue for anything exploitable. We will acknowledge within 3 working days.

## The security model, in one paragraph

Artifacts are untrusted HTML written by agents. Every page is served with
`sandbox` (no `allow-same-origin`), an opaque origin, `connect-src 'none'`, `form-action 'none'`,
`img-src data: blob:` and `frame-ancestors` limited to the viewer that minted the token. The page can
run its own scripts, draw anything, and do nothing else: no network, no storage of a real origin, no
top navigation. The validator in `src/domain/policy/contract.ts` refuses a page that would need any
of it, and `src/domain/policy/csp.ts` builds the header from the same `Limits`, so what an author is
told at publish time is what the browser enforces at view time.

## In scope

- Escaping the sandbox or CSP (cookie or origin access, network egress from a page).
- Reading or writing artifacts belonging to another owner (tool surface, share links, view tokens).
- View-token forgery or replay beyond its TTL; share-token brute force.
- Store-level invariants: version regression, silent overwrite under concurrency.

## Out of scope

- Content moderation of artifacts a deployment chose to host.
- Denial of service against a self-hosted instance.
- Anything requiring control of the deployment's `VIEW_SECRET` or KV namespace.

## Hardening checklist for a public deployment

1. `VIEW_SECRET` from a secret manager, 32+ random bytes, rotated on suspicion (invalidates view
   links only).
2. Serve artifacts from a host that sets no cookies and shares no parent domain with your app.
3. Use the Postgres adapter if more than one writer exists — KV's capabilities are documented, and
   last-writer-wins is a correctness bug for concurrent agents, not a security one.
4. For a public instance, follow `docs/demo.md`: Turnstile at signup, per-token quotas, TTL, a
   separate demo host, `noindex`, and a report queue.
