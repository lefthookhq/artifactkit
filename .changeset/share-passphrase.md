---
"@artifactkitdev/core": minor
---

Share links can take a passphrase. `artifact_share({ password })`, `POST /api/artifacts/{id}/share { password }`
and `artifactkit share <id> --password …` set 4-128 characters; the link then serves a password page until
the visitor enters it and carries an `?k=` proof (12 h, re-keyed when the password changes) instead of a
cookie. Only a PBKDF2-SHA256 hash is stored (`artifact_meta.share_password_hash`), `""` removes the
passphrase, a rotation keeps it, and `unshare` drops it. Setting or clearing it emits
`artifact.share.protected`; metadata responses report `passwordProtected`. Postgres and Supabase needed a
column and Supabase a schema version bump (`artifactkit_schema_version()` is now 3), because an older
write function would store the share without the passphrase and leave the link open.