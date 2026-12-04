# Collaboration extension

ArtifactKit supplies portable capabilities; the embedding application owns its viewer, brand, authentication, email delivery/verification and consent copy.

- Wire `state: adapter.state`, `access: adapter.access` and optionally `leads: adapter.leads` into your dependencies. Existing deployments must apply `SUPABASE_COLLABORATION_SCHEMA_SQL` after the base migration. New installations can apply `adapter.schema`.
- The Supabase state adapter supports atomic revisions and serializes writes per artifact to enforce the 256 KiB value, 20 MiB artifact and 1000 keys/scope limits.
- `AccessSettings` configures the link role (`viewer`, `commenter`, `contributor`, `editor`, or `null` for named-email access), named email grants, verified-email commenting, verified viewing and optional lead capture. Use `setAccessSettings` with the last revision. Only the owner manages settings. A settings update does not create a public link.
- `AccessIdentity.verifiedEmail` must be established by your trusted verification adapter, never copied from request JSON or an artifact message. Owner identity is supplied by existing host authentication.
- `accessFor` grants editing and commenting to verified identities only. Editors may update HTML and shared state, not change settings, ownership or delete artifacts. Host routes must authorize every operation and scope replies/status changes to the same artifact.
- Roles map onto capability levels (ADR 0006): viewer and commenter hold `view`, **contributor** holds `interact` (signed in; may write where a page's `db` rules allow, may not republish), editor holds `admin`. `comment` is a separate permission. `levelFor` returns `{ level, comment }`; `accessFor` derives its four booleans from it. A new `contributor` value needs no migration (the settings are `jsonb`). Before rolling back to a build without it, set any `contributor` grant back to `commenter`.
- A link role above `viewer` only means something when visitors can be identified, so `setAccessSettings` refuses it unless a `PrincipalDirectory` is wired or you set `Deps.verifiesVisitors: true` (a host that verifies email itself and passes `AccessIdentity`). `getAccessSettings` returns `canIdentifyVisitors` for your sharing UI.
- `updateArtifact` accepts an optional `editor` context. It rechecks the current token and persisted access policy before allowing an editor update; the version guard and `createdBy` attribution remain intact.
- Mint guest frame tokens with `share: { token, accessRev }`. The serving path checks the current link and policy revision on each load. Owner tokens remain backwards compatible. Restricted/email-gated raw `/s` requests are refused: serve those through the authenticated host viewer.
- Import `createStorageHost` from `artifactkit/browser/host` in your trusted viewer; inline `installStorageBridge` from `artifactkit/browser/bridge` into the artifact. The host selects artifact and identity; the frame cannot select either. The artifact retains its opaque origin and `connect-src 'none'`.
- Personal state can support a reader's own interactions. Require editor access for mutations to shared state in your host adapter.
- The standard REST state/comment endpoints are owner-only. A host supporting collaborators should use the application use cases behind its own capability-checked routes.

The Supabase `leads` adapter implements the existing `LeadStore`, so email gates and verified-comment opt-ins can use the same storage. `Lead` now accepts optional `verifiedAt` and `consent` evidence. Proving email ownership is separate from opting into follow-up. This adapter does not send email or subscribe anyone to a marketing service.

The package supplies no default brand or built-in viewer. Add those in the host application.
