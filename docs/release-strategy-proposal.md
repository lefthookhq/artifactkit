# ArtifactKit publishing audit and proposed architecture

Status: audit snapshot and proposal. Sean approved @artifactkit/core as one package, main/latest and next/next, and Sean approving his own dispatches. The implementation and remaining setup are documented in releases.md.

**Naming update, 2026-12-02:** Sean secured `artifactkit.dev` and the `artifactkitdev` npm
organization. The approved implementation name is now `@artifactkitdev/core`; references to
`@artifactkit/core` below describe the original proposal, not the current publishing target.

Audited 2026-12-01 America/New_York (registry checks 2026-12-02 UTC).
Repository: `lefthookhq/artifactkit`, commit `77432a4c40989cd50d73a82e3f6567a60abb0ac0`.
The audit phase did not publish packages, claim scopes, change settings or dispatch workflows.
After Sean approved the architecture, the implementation configured the protected GitHub release
environment and read-only default workflow permissions; see releases.md and release-validation.md.
Registry setup and publishing remain unperformed.

## Recommendation

Keep one package with subpath exports. Subject to scope ownership and the maintainer's decision,
rename it to `@artifactkit/core` before its first registry publication. Keep the `artifactkit`
CLI binary. Retain Changesets and npm; do not introduce a monorepo, custom release engine,
or a dependency on the maintainers' hosted services.

Prepare versions and changelogs in reviewed PRs. Publish only a reviewed commit from `main`
to `latest`, or from `next` to `next`, through a manually dispatched, environment-protected
GitHub Actions workflow. Use npm OIDC exclusively for CI publishing, with provenance.
Keep preparation and publication separate so creating a release PR cannot publish anything.

## Observed repository and registry state

| Area | Evidence and consequence |
| --- | --- |
| Package boundary | One root package, `artifactkit@0.1.0`; no workspaces. Domain, ports, use cases, CLI, HTTP, MCP and adapters ship together through 14 export paths. |
| Dependencies | No declared runtime dependencies. Postgres takes an injected pool interface; MCP takes a structural server interface. There is no large vendor SDK forcing an adapter split. |
| Portability | Domain/application boundaries have architecture tests. The root entry imports Node crypto and filesystem code; Worker consumers need appropriate subpaths. This calls for export hygiene, not necessarily separate packages. |
| Broken public entry | `./domain` points to `dist/domain/index.js` and `.d.ts`, but `src/domain/index.ts` does not exist. Both files are absent from the pack manifest. |
| Package contents | Dry-run: 235 files, 194,288 bytes compressed, 731,201 unpacked. Includes assets/site and 112 map files; maps refer to omitted source files. Review source inclusion or map policy before first publication. |
| Versioning | Changesets CLI 3.1.0 and five pending changesets already exist. `changeset status` proposes a minor bump, ordinarily 0.1.0 → 0.2.0. Rename their package keys if the package is renamed. |
| Lockfiles | npm and pnpm lockfiles coexist. CI and documented commands use npm. Keep `package-lock.json`; remove the pnpm lockfile after approval of the strategy. Pin the development toolchain. |
| Release workflow | Runs on every `main` push; combines version PR creation and publication. Global contents/PR/OIDC write permissions, no protected environment, mutable action tags, npm token fallback. Node 22 alone does not establish the installed npm CLI's OIDC capability. |
| Actual activation | GitHub API returned no Actions variables, so `RELEASE_ENABLED` is unset and the publish action is disabled. A successful Release workflow currently does not prove a successful publication. |
| Actual approvals | No environments, no rulesets, and `main` is unprotected. Default workflow permissions are write and Actions may approve PR reviews. These are settings observed through read-only GitHub API calls, not inferred from YAML. |
| Public registry | `GET https://registry.npmjs.org/artifactkit` and `/@artifactkit%2fcore` returned 404. Scope search returned zero public results. Org and user pages both returned 403. |

**Scope availability remains unconfirmed.** An empty scope search does not rule out an existing
user, organization, private packages, or a reserved name. npm scopes correspond to account/org
names; a human must check the signed-in organization creation flow or existing org ownership.
Do not submit that form without explicit approval. See [npm scopes](https://docs.npmjs.com/about-scopes/).

Validation performed: locked dependency installation with lifecycle scripts disabled, followed by
typecheck, build, all 181 tests (181 passed), pack inspection, and Changesets status. Local tooling
was Node 23.5.0/npm 10.9.2; Changesets reports that Node 23 is outside its supported engines.
Repeat the release checks on pinned Node 24 before accepting implementation. Existing GitHub CI
for this SHA also succeeded on its configured matrix.

`npm audit` reported three high-severity entries tracing to one `ws` advisory through
`wrangler → miniflare → ws`. These are development/deployment tools, not installed production
dependencies of the package. Resolve with a compatible patched toolchain and rerun checks;
do not blindly apply the offered major Wrangler downgrade. Advisory:
[GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr).

## Why retain the package boundary

The existing architecture separates concerns in source and already lets consumers select adapters.
A split would add manifests, dependency ranges, build ordering, publish bootstraps and permissions
without currently reducing runtime dependency installation. Keep domain/application/ports together;
keep adapters and CLI in this package until their dependencies, owners or release cadence diverge.

Reconsider extraction when an adapter adds a substantial vendor SDK, the CLI needs an independent
compatibility policy, or a browser-only consumer needs a distinctly smaller supported API. First
repair the domain barrel and test every declared runtime/type export from a real packed install.
Consider explicit web-runtime and browser exports based on actual consumer needs. Keep hosting
examples and deployments outside the public runtime API.

If a second independent package is justified later, adopt npm workspaces in this repository,
a private root, and `packages/*` manifests. Use independent Changesets versions by default;
declare ordinary supported semver dependency ranges and test the packed dependency graph.
Changesets can coordinate dependent bumps without forcing every package to the same version.
Use linked/fixed groups only for a documented compatibility requirement. No Turborepo/Nx is
needed merely to publish two packages.

## Proposed release components

| Component | Proposed behavior |
| --- | --- |
| CI | PRs and pushes on `main`/`next`; Node 22 supported patch and Node 24; typecheck, tests, build, real pack/install smoke test, every declared export and CLI help. Explicit read permissions. No OIDC or npm credentials. |
| Release preparation | Retain `changesets/action` as a version-only bot, creating reviewed PRs with changelog, manifest and synchronized npm lockfile. Give it contents/PR write but no OIDC. Agents may also prepare these PRs using the existing CLI and GitHub authentication. |
| Publish workflow | Fixed filename `publish.yml`; `workflow_dispatch`; select channel and full commit SHA. Reject other branches, SHA/ref mismatches and invalid version/channel combinations. Require the intended release branch tip to match the approved SHA. Check out that immutable SHA with persisted checkout credentials disabled. |
| Review evidence | Before approval, show package/version/channel/SHA, release notes, checks, pack list and digest in the run summary. Revalidate the same SHA and package plan after approval. Do not resolve a moving branch after approval. |
| Publish job | GitHub-hosted Ubuntu; pinned Node 24 and compatible exact npm version; clean locked install, no dependency cache restored, build and package checks; `contents: read`, `id-token: write` only here. Protected `npm-release` environment. No `NPM_TOKEN` or `NODE_AUTH_TOKEN` secret mapping. |
| Publish command | Existing Changesets CLI (`changeset publish`, channel selected and validated from branch/prerelease state). Explicit public registry/access, provenance enabled. Serialize publishes across both channels; never cancel an in-progress publish. |
| Release records | Separate post-publish job with contents write to push Changesets tags and create GitHub release notes. Record exact npm versions, integrity and provenance. Distinguish registry success from a later GitHub tag/release failure. |
| Activation | Retain a default-off `RELEASE_ENABLED` switch. Configure actual protections and npm trust before activation. The switch is an operational brake, not an approval control. |

Pin third-party Actions to reviewed full commit SHAs and use Dependabot for updates. Use the
installed Changesets binary through npm scripts, avoiding unpinned `npx` downloads in release jobs.
Keep workflow logic and any small validation script in ArtifactKit, with no shared infrastructure
or credentials from the maintainers' other services. The GitHub repository can remain in `lefthookhq`;
moving it is unnecessary and would require updating npm trust and repository metadata.

Current [GitHub workflow-trigger documentation](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
allows `GITHUB_TOKEN`-created/updated PRs to generate CI runs in an approval-required state for
opened/synchronize/reopened events. A maintainer must approve those runs and verify checks for
the current release PR SHA. Other token-triggered events still have recursion restrictions.
Confirm this behavior on the actual repository during implementation; provide CI `workflow_dispatch`
as a fallback. Do not silently merge unchecked bot release PRs or add a broad personal token.
No additional GitHub App is needed for the proposed human-reviewed flow.

## Stable and prerelease channels

`main` holds stable manifests; stable versions publish to `latest`. `next` holds Changesets
prerelease state with tag `next`; versions such as `0.2.0-next.0` publish only to `next`.
Publishing a prerelease must leave the existing `latest` value unchanged. Dist-tags alone do
not turn a stable semver into a prerelease, and moving `latest` to a prerelease is forbidden.

On `next`, set Changesets `baseBranch` to `next`, run `changeset pre enter next`, and commit the
generated state. Prepare/version/review each prerelease normally. Keep stable fixes flowing
from `main` into `next`; reconcile version and lockfile conflicts rather than overwriting them.
Changesets prerelease mode applies to the package set, not a hand-picked subset.

For graduation, prepare a reviewed promotion PR: synchronize stable fixes, run `changeset pre exit`,
restore `baseBranch: main`, and merge the exit intent to `main`. Prepare/review the resulting
stable version/changelog there before dispatching publication. Suspend `next` publication during
the transition. Preserve any `.changeset/pre/` files maintained by Changesets 3 until it consumes
them. Do not edit prerelease versions by hand or reuse an already published version.
See the [Changesets prerelease guide](https://changesets.dev/guide/prereleases).

Test entry, two successive prereleases, an intervening stable fix, exit, and graduation in a
disposable checkout without registry writes before enabling the channel. Check version/tag state
before publication; do not allow `changeset publish` to discover and release unrelated new packages.

## Human controls and first publication

Configure branch rules requiring reviewed PRs and CI, restrict bypass to deliberate emergency
administration, and require owner review of workflows/release policy. Give Actions read permissions
by default. Permit Changesets PR creation using GitHub's combined create/approve setting, but never
use the bot to approve reviews. Set `npm-release` to require Sean or a named
release maintainer and permit only `main` and `next` branches, not arbitrary tags. A sole maintainer
needs self-review permitted for their own dispatch; prevention of self-review requires another human.
An environment name in YAML alone does not configure these controls. See
[GitHub environment protection](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments).

Bootstrap, **only after explicit approval of the package name and exact first version**:

1. Human checks/creates the npm organization, enables account/org 2FA and assigns package rights.
   Scope ownership is independent of the GitHub organization. Confirm public MIT publication.
2. Merge the implementation with publishing disabled. Configure and inspect the GitHub protections.
3. Prepare a real first prerelease in a reviewed PR. A maintainer logs into npm interactively and
   publishes that reviewed version with `--access public --tag next --provenance=false` from the
   reviewed build. This local bootstrap has **no CI provenance**; do not represent it as attested.
   Do not create a meaningless empty version or put a bootstrap publishing token in Actions.
4. Configure each package's trusted publisher for owner `lefthookhq`, repository `artifactkit`,
   filename `publish.yml`, environment `npm-release`, and explicit direct-publish permission.
   Record/read back the settings. Current official [npm trust CLI](https://docs.npmjs.com/cli/v12/commands/npm-trust/)
   supports this, e.g. `npm trust github <package> --file publish.yml --repository lefthookhq/artifactkit --environment npm-release --allow-publish`.
   This is a registry mutation and must not be run without approval.
5. Prepare a new prerelease version and use the protected OIDC workflow. A newly configured trust
   must complete a successful publish within two days. Verify version, `next`, unchanged `latest`,
   integrity, provenance source identity, Git tag and release record.
6. After verification, require 2FA and disallow traditional publishing tokens in npm package settings;
   remove obsolete tokens if any, with approval. Keep interactive human recovery access and document
   maintainers. Enable routine releases only after the bootstrap checks pass.

The [npm trusted-publisher requirements](https://docs.npmjs.com/trusted-publishers/) currently include
npm >=11.5.1 and Node >=22.14, cloud-hosted runners, and public source/package for automatic
provenance. OIDC is not authentication for private dependency installation. Pin a tested npm version
rather than relying on the runner's bundled CLI. Trust is configured per package, with up to ten
publishers; configurations bind workflow/environment identity. Do not enable dist-tag administration
unless needed; it has separate permissions and newer CLI requirements.

An alternative bootstrap is [npm staged publishing](https://docs.npmjs.com/staged-publishing/),
which creates a public `0.0.0-stage` placeholder for a new package. That still makes a registry change.
For routine releases, Changesets 3.1.0 already supports `publish --stage`: a stage-only trusted
publisher plus npm 2FA approval gives an additional registry-side human gate. Prefer direct OIDC
behind GitHub approval initially for less operational overhead; choose staged publishing if Sean
wants approval outside GitHub too. Staging/tagging/release finalization must then wait for actual
npm approval; a successful staging command is not a published release.

## Agent operating contract after implementation

**Create a package:** first propose why a subpath is insufficient. A human approves the new public
name and responsibility. Include manifest exports/types/files/bin, MIT license, README, repository
metadata (and directory for a workspace), minimal dependencies and packed consumer tests. Add a
Changeset using the actual package name. Set it private until explicitly approved for publication;
review the publish plan so newly added packages cannot publish incidentally. Each new registry
package requires its own approved bootstrap and trusted-publisher configuration.

**Prepare a release:** start from a clean synchronized branch, run `npm ci`, `npm run typecheck`,
`npm test`, `npm run build`, `npm run changeset -- status`, then prepare a branch with
`npm run changeset -- version` and synchronize the lockfile. Review the generated diff, pack/install
it and open a release PR with versions, channel, changelog, compatibility notes and test evidence.
Agents may prepare changes; humans approve merges and publishing. No direct `npm version`, local
publishing, token fallback, scope creation or trust mutation without explicit authorization.

**Monitor:** use `gh run list --workflow publish.yml`, `gh run view <run-id>`, then
`npm view <package>@<version> version dist.integrity dist.attestations --json` and
`npm view <package> dist-tags --json`. Inspect the provenance link against the expected repository,
workflow and commit. Verify signatures in an isolated installed consumer with `npm audit signatures`.
Record run URL, approval, commit, channel and package/version in the GitHub release/run summary.
Use GitHub's failure notifications; add scheduled reconciliation only if requested.

**Recover:** never reuse or overwrite published versions. If publication partially succeeds,
inspect each package's registry version/integrity before retrying the same reviewed plan. Changesets
skips existing versions, but verify they are the intended artifacts. If npm succeeded and GitHub
tagging failed, repair the tag/release record without publishing another version. Fix a broken release
with a new patch; deprecation, unpublish, dist-tag changes and permission/trust changes need specific
human approval. Keep version history and an incident note; do not use unpublish as rollback automation.

## Decisions before implementation

1. Package identity: `@artifactkit/core` (recommended if the scope can be owned) or retain `artifactkit`?
   Either preserves a single package. Rename docs/imports/changeset keys and lockfile consistently.
2. Release approver identity and whether Sean may approve his own dispatch (practical for one maintainer).
   Is GitHub approval sufficient, or should npm staged/2FA approval also be mandatory?
3. Separate `next` branch (recommended for stable fixes during previews) or sequential prerelease cycles?
4. Retain version-only Changesets PR automation (recommended), including human approval of bot PR
   CI, or use only agent/human-prepared version PRs? Neither path needs an npm token or a new GitHub App.

Once resolved: repair packaging, align the toolchain/lockfile, implement and test the workflows and
channel checks, add contributor/agent runbooks, and deliver a reviewable diff with publishing disabled.
Actual registry bootstrapping and activation remain separate explicitly approved operations.
