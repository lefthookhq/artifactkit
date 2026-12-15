---
"@artifactkitdev/core": minor
---

Add a `SharePasswordHasher` port for share passphrases. `Deps` (and so `createArtifactTools` and `createArtifactHandler`) accept `passwordHasher`, which writes every new hash, and `passwordHashers`, further formats that may verify, matched by stored prefix. The built-in PBKDF2 is the default and is exported as `pbkdf2Hasher`; stored hashes and default behaviour are unchanged. A stored hash with an unknown prefix fails closed. A hasher may offer `needsRehash`, and `Deps.onSharePasswordStale` lets a host opt in to rewriting a stale hash after a good verify; the kit never writes during verification. Also exports `constantTimeEqual`.
