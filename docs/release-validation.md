# Release implementation validation

Initially implemented on branch `codex/npm-release-management` after Sean approved the one-package
`@artifactkit/core` name, `main/latest`, `next/next`, and self-approval of dispatches by Sean.
The original audit/proposal remains in `release-strategy-proposal.md`; the operating procedure
is `releases.md`. The separate MCP source assessment is `npm-mcp-assessment.md`.


On 2026-12-02 Sean confirmed ownership of `artifactkit.dev` and the `artifactkitdev` npm organization.
The package, release policy, pending changesets, install/import examples and workflow checks now
use **`@artifactkitdev/core`**. The CLI stays `artifactkit`, and publishing remains disabled.

## Completed checks

- Clean locked install with lifecycle scripts disabled and npm 12.2.3.
- Node 24.22.2: typecheck, 187 tests, and packed-consumer verification passed.
- Node 22.22.2: typecheck, 187 tests, and packed-consumer verification passed.
- Consumer checks install the actual tarball offline and import all 18 JS entry points, resolve all
  declaration entry points under strict NodeNext checking, and execute the installed CLI help.
- Release tests cover stable/next state separation, unversioned work, SHA/registry/package mistakes,
  extra packages and wrong tags in the publish plan, OIDC identity/token fallback, and missing or
  bypassable reviewer/branch restrictions. Real Changesets exercises successive prereleases,
  incorporating a stable-fix changeset, and graduation.
- A separate disposable checkout rehearsed actual Changesets version → registry-read publish-plan
  → pack → policy validation for `0.2.0-next.0`. A deliberately altered tarball was rejected. No
  publish command was executed during the rehearsal.
- `actionlint` 1.7.12 and `git diff --check` passed.
- The locked dependency audit reports zero vulnerabilities after the narrow Miniflare/ws override.

## GitHub settings applied and read back

- `npm-release`: reviewer `seanspeaks`, self-review allowed, administrator bypass disabled.
- Deployment branch policies: exactly `main` and `next`, both type branch.
- Default workflow permissions changed from write to read. The combined Actions create/approve PR
  option remains enabled because Changesets uses it for PR creation; the workflow never approves PRs.
- The implementation's real environment preflight succeeds against these settings.
- Active ruleset `ArtifactKit release branches` requires PRs, both CI matrix checks and resolved
  conversations on main/next; it blocks force pushes/deletion and has no bypass actors. It requires
  zero PR approvals for sole-maintainer usability; Sean's release environment approval is mandatory.
- `RELEASE_ENABLED` remains unset. No publish workflow was dispatched.

## Remaining activation work

Review/merge the implementation and verify hosted Linux CI. Create `next` from the reviewed
implementation with its own Changesets base branch and prerelease state. A signed-in human must
confirm publishing rights in the secured `artifactkitdev` org and explicitly approve the first package
publication and npm trust configuration. Those registry operations
were not performed. Actual OIDC publication, registry signatures/provenance and GitHub release
finalization cannot be verified end to end until an approved first real CI publication.

No npm organization or package was created, no registry permission or tag was changed, no npm
publishing credential was added, and no code was merged by the agent.
