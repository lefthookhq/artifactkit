---
'@artifactkitdev/core': minor
---

Add an `oidc` auth policy. A host that already signs users in with Google Workspace, Microsoft
Entra, Okta, Auth0 or Keycloak can now hand ArtifactKit the OIDC token instead of inventing a
token table: `oidcAuth` verifies the signature against the provider's JWKS (RS256/PS256/RS384…),
checks issuer, audience and expiry with a configurable clock skew, optionally restricts sign-in to
an email domain (reading both `email` and Google's `hd` claim), and caches the key set with a
single refetch when the provider rotates to a new `kid`. `ARTIFACTKIT_AUTH=oidc` wires it from
`ARTIFACTKIT_OIDC_ISSUER`, `ARTIFACTKIT_OIDC_AUDIENCE`, `ARTIFACTKIT_OIDC_JWKS` and
`ARTIFACTKIT_OIDC_DOMAINS`. No new dependencies; the kit still needs no account or hosted service
to run.
