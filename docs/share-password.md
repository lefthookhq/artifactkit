# Share passphrases

A share link is a capability: whoever holds the URL reads the page. A passphrase adds one more thing
they must know, without turning the link into a grant — there is still no account, no invite, no
email, and nothing to revoke for one reader.

## Setting one

All three surfaces send the same field, so a script and an agent say the same thing:

| Surface | Call |
|---|---|
| MCP | `artifact_share({ id, password: "correct horse" })` — `password: ""` removes it |
| HTTP | `POST /api/artifacts/{id}/share` with `{ "password": "correct horse" }`, or `{ "password": "" }` |
| CLI | `artifactkit share <id> --password "correct horse"` — `--no-password` removes it |

Omitting the field leaves an existing passphrase alone; `rotate: true` carries it over, because
rotating is how you kill a leaked link, not how you unlock one. Every response reports
`passwordProtected` so a caller knows whether the link it just got is bare.

4–128 characters, no control characters. Four is deliberate: this is a speed bump for someone who
already has the link — "the client's name", a word agreed on a call — not an account credential.
PBKDF2 still costs about 60 ms per guess, so a short secret is not brute-forceable through the form;
it is only weak against someone who knows the sender, which is the trust a share link already
assumes. A deployment that needs more can wrap the use case and refuse shorter secrets.

## What the visitor sees

1. `GET /s/<token>` serves a password page (ours, on our origin, no script, `form-action 'self'`,
   never framed). The artifact is not in the response, and neither is anything about it beyond the
   title.
2. `POST /s/<token>` with the passphrase answers **401** with the same page and no artifact bytes, or
   **303** to `/s/<token>?k=<proof>`.
3. The proof is `<exp>.<hmac>`, signed with the stored hash, valid 12 hours. It names one token, and
   every outstanding proof dies the moment the passphrase changes — the HMAC key *is* the stored
   hash, so there is nothing to look up and nothing to expire.

## Guessing

The form is throttled **before any hashing runs**: 10 attempts per 10 minutes for one
(artifact, address) and 60 an hour for the artifact, then **429** with `Retry-After`. Both windows are
in-process by default; pass `HandlerOptions.passphraseLimiter` to share one across instances. This is
what makes a four-character minimum defensible — without it, a 4-character secret is a few hours of
guessing from one connection, and the passphrase would only stop someone who never tried.

## What is deliberately not done

- **No cookie.** A cookie here would be a session on the artifacts origin, which the two-origin split
  exists to prevent. The proof rides in the URL instead; a protected page is served
  `Cache-Control: private, no-store` so a shared cache cannot hand the proof to the next reader.
- **No strength rules beyond length.** No character classes, no "must contain a symbol": a shared
  secret typed on a phone is the use case.
- **No reader identity.** If you need to know *who* read a page, that is a grant
  ([`docs/access.md`](access.md)), not a passphrase. Keep one secret per reader if you want to
  revoke one reader.
- **No event names the secret.** Setting or clearing a passphrase emits `artifact.share.protected`
  (`passwordProtected: true|false`); the hash never leaves the metadata row and is never returned by
  a tool.

## Storage

The hash lives in the artifact metadata (`sharePasswordHash`), written by the same commit that writes
the share and removed by the same commit that removes it — `unshare` clears it, so a later re-share
is a bare link.

- memory / fs / Cloudflare KV keep it in the stored document.
- Postgres and Supabase needed a column (`share_password_hash`) and, on Supabase, a schema version
  bump: `artifactkit_schema_version()` now returns **3**. An older project's write function has no
  column to fill and would store the share *without* the passphrase — a link that looks protected and
  is not — so the adapter refuses the write and tells you to re-run `SUPABASE_SCHEMA_SQL`.

Algorithm: `pbkdf2-sha256$210000$<salt>$<key>`, base64url. WebCrypto rather than `node:crypto`, because
the same core runs on Workers, Deno and Bun; the stored value names its algorithm, so a node-only
deployment can add scrypt later without invalidating anything already stored.
## Other hash formats

The format is a port. `SharePasswordHasher` is a `prefix`, `hash()`, `verify()` and an optional
`needsRehash()`; the built-in PBKDF2 is exported as `pbkdf2Hasher` and is the default.

```ts
const deps: Deps = {
  // ...
  passwordHasher: myHasher,            // writes every new hash (prefix e.g. "argon2id$")
  passwordHashers: [legacyHasher],     // further formats that may verify (e.g. prefix "scrypt$")
};
```

- **Verification picks by prefix.** `pbkdf2Hasher` and `passwordHasher` can always verify; add others
  through `passwordHashers`. A stored value whose prefix nobody claims **fails closed**, and so does a
  hasher that throws or returns anything other than exactly `true`.
- **Hashes already stored keep working.** No migration. Unlock proofs are keyed by the stored string,
  so mixed formats change nothing about proofs, and changing a passphrase still kills every proof.
- **Passphrases reach your hasher NFKC-normalised**, the same form the length check returns, so a passphrase unlocks with the text that set it.
- **Your hasher's contract:** `hash` returns a value starting with `prefix` (the kit refuses anything
  else rather than store a hash that could never verify); `verify` compares in constant time (the
  exported `constantTimeEqual` is the one the built-in uses), returns `false` rather than throwing on a
  value it cannot parse, and logs neither argument. Prefixes must be non-empty and unique; a bad
  configuration throws when `createArtifactTools` or `createArtifactHandler` is constructed.
- **No rehash on verify by default.** A serving path may be read-only, so verifying never writes.
  `needsRehash(stored)` is consulted after a successful verify; if it says yes and the host installed
  `Deps.onSharePasswordStale`, that callback receives `{ artifactId, previous, replacement }` and the
  host does its own compare-and-set write. If it does write, the unlock proof for that visit is keyed by the hash now stored, so the redirect still unlocks. Without the callback nothing happens. Callback errors are
  swallowed, so a failed rewrite never locks out a reader who typed the right passphrase.
- **Hashes are never returned.** Tool and API responses carry `passwordProtected` only; the 4 to 128
  character rule is unchanged.
