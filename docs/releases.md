# Publishing and releases

ArtifactKit ships one public MIT package, `@artifactkitdev/core`, with the `artifactkit` executable.
Source modules and adapters remain in this repository. npm is the only package manager;
`package-lock.json` is authoritative. Use Node from `.nvmrc` and npm 12.2.3 (`packageManager`).
CI installs the pinned npm CLI in an isolated runner-temporary prefix, avoiding in-place npm upgrades.
There are no dependencies on any maintainer-operated hosted service in the release system.

## Release path

1. Contributors add changesets with `npm run changeset`. Use `@artifactkitdev/core` as the package.
2. The **Version packages** workflow uses Changesets to open/update a version PR on `main` or
   `next`. It updates the manifest, changelog and npm lockfile. It cannot publish.
3. Sean reviews the release PR, approves its CI if GitHub requires it, and merges only after checks
   pass. Agents may prepare and monitor PRs; an agent acting with Sean's credentials is not a human
   release approval. CI has a manual dispatch fallback for the PR branch.
4. A human dispatches **Publish npm** from the channel branch with the full reviewed commit SHA.
   The commit must equal both GitHub's event SHA and that branch's current tip. `main` accepts stable
   semver on `latest`; `next` accepts only `X.Y.Z-next.N` with active Changesets prerelease state.
5. An unprivileged job tests and packs with Changesets. Its summary shows the version, channel,
   commit, SHA-512 integrity, changelog and packed contents; the immutable artifact is downloadable.
6. Sean reviews those artifacts and approves the `npm-release` environment. Only then does the
   publishing job get OIDC permission. It rechecks branch identity, actual environment protection,
   Changesets plan and tarball digest, and publishes the already reviewed tarball, without rebuilding.
7. Registry version/integrity, attestations and channel are checked; npm verifies signatures and
   attestations. A separate job creates the Git tag/GitHub release and attaches the receipt/tarball.
   `next` releases must leave `latest` unchanged. Releases across both branches are serialized.

The identifier guard (`npm run check:identifiers`) scans every file `npm pack` would publish, and in the
publish workflow the packed tarball itself, for company, customer or person identifiers, non-example email
addresses, private hostnames and credential-shaped strings. The patterns and the per-file exceptions, each with a
one-line reason, live in `scripts/identifier-policy.json`; to excuse a finding add a narrow `allow` entry there
rather than loosening a pattern. CI and the publish workflow both run it, so a finding blocks the release.

The version job needs GitHub contents/PR write permissions. The publish job has contents/actions
read plus `id-token: write`; only the record job has contents write. There are no npm secret tokens.
Actions are pinned to full commits and Dependabot proposes updates. Release installs use locked
dependencies with install scripts disabled and do not restore dependency caches.

## One-time GitHub setup

The existing release workflow uses the protected `npm-release` environment. Follow these steps
when provisioning a new release repository, or use them to audit the existing protection.

- Create `npm-release` with **seanspeaks** as its only required reviewer. Allow self-review so Sean
  can approve his own dispatch. Disable administrator bypass of deployment protections in the UI.
- Set selected deployment branches to exactly `main` and `next`, type **branch**, with no wildcard
  or tag policies. `scripts/check-release-environment.mjs` checks bypass/reviewer/self-review/branch settings
  before and after approval and fails closed if they are absent or differ.
- Protect `main` and `next`: require PRs, required CI checks `test (22.22.2)` and `test (24.22.2)`,
  disallow force pushes/deletion, and require conversation resolution. Require Sean's review of
  bot-authored release PRs and workflow/release-policy changes. `CODEOWNERS` names that owner.
  For a sole maintainer, a mandatory approval of every Sean-authored PR would require a second
  maintainer; configure that stronger branch rule only once another reviewer exists. Preserve the
  release environment's mandatory human approval regardless.
- Set the repository's default workflow permission to read. Permit Actions to create PRs for the
  Changesets bot, but do not let agents use that capability to approve release reviews. GitHub's
  repository setting combines PR creation/review capability; the version bot itself never approves.
- During bootstrap or a release pause, keep `RELEASE_ENABLED` unset or false. A publish dispatch
  fails while that flag is off. Enable the flag after the package bootstrap, trusted publisher and
  protection checks are confirmed.

The repository remains in `lefthookhq`; the npm scope is independent. Moving GitHub ownership is
unnecessary and would require updating workflow/repository identity and npm trust.

## npm scope and first package bootstrap

Sean confirmed on 2026-12-02 that `artifactkit.dev` and the `artifactkitdev` npm organization are
secured. The approved package name is `@artifactkitdev/core`. The original `artifactkit` scope and
its attempted variants were unavailable; the historical audit records those earlier checks.

The approved bootstrap `0.2.3-next.0` and GitHub trusted publisher were created on 2026-12-04.
New packages still require their own specific approval; do not create placeholders or registry trust
or change registry permissions merely because another package has been approved.

1. Using the existing `artifactkitdev` organization, confirm the publishing account is an owner with
   appropriate package rights. Enable account and organization 2FA and verify the account email.
   Record recovery ownership outside the repository. Do not put credentials or recovery codes in logs.
2. Merge the release implementation with publishing disabled. Create a protected `next` branch from
   `main`, change `.changeset/config.json` to `baseBranch: next`, and run:

   ```sh
   npm ci --ignore-scripts
   npm run changeset -- pre enter next
   ```

   Commit the prerelease state/config. Let Changesets prepare the first version PR (the queued
   minor changes ordinarily produce `0.2.0-next.0`). Review, test and merge it. Approve the exact
   package/version/commit/channel for bootstrap before the following mutating step.
3. From that clean, reviewed checkout, a human uses interactive `npm login`, confirms `npm whoami`,
   builds/tests and packs with `npm run test:package`, `npm run build`, then `npm pack --ignore-scripts`.
   Inspect the pack. Publish that real prerelease tarball interactively:

   ```sh
   # Replace VERSION with the exact reviewed prerelease version; this is irreversible.
   npm publish ./artifactkitdev-core-VERSION.tgz --registry=https://registry.npmjs.org \
     --access=public --tag=next --provenance=false
   ```

   npm may take several minutes to process an accepted publish. A successful command is not yet
   registry verification; wait for the exact version and integrity before continuing. npm can create
   a temporary holding version during processing. Do not publish again while waiting.

   npm also assigns `latest` on first publication even with `--tag=next`, and the registry rejects
   removing `latest` (HTTP 400; see [npm/cli #8490](https://github.com/npm/cli/issues/8490)). Until
   stable graduation, default installs can therefore resolve to the bootstrap preview. Do not
   describe that tag as a stable release. Later previews must preserve this existing baseline;
   stable graduation replaces it with the reviewed stable version.

   Local bootstrap has no CI provenance. Do not advertise it as attested or use an empty package
   solely to occupy a name. `--provenance=false` is an explicit bootstrap exception to the manifest
   setting, not a change to routine CI publishing. No publishing token goes into GitHub.
4. After explicit approval, add this trusted publisher in npm package settings:

   | Field | Value |
   | --- | --- |
   | Provider | GitHub Actions |
   | Organization | `lefthookhq` |
   | Repository | `artifactkit` |
   | Workflow filename | `publish.yml` (filename only) |
   | Environment | `npm-release` |
   | Allowed action | Direct `npm publish` |
   | Dist-tag administration | Leave disabled; publishing sets its channel tag |

   The official npm CLI also supports this human-operated setup:

   ```sh
   # Registry mutation: run only after approval.
   npm trust github @artifactkitdev/core --file publish.yml --repository lefthookhq/artifactkit \
     --environment npm-release --allow-publish
   npm trust list @artifactkitdev/core
   ```

5. Prepare a new prerelease Changeset/version PR. A new trust must publish successfully within two
   days, so schedule this verification with Sean available. Enable `RELEASE_ENABLED=true` only when
   ready, dispatch `publish.yml` from `next` for that new SHA, and approve the environment after
   reviewing the plan. Never attempt to republish the bootstrap version.
6. Verify the npm receipt, `next`, unchanged `latest`, provenance identity and GitHub release. After
   explicit approval, set npm publishing access to **require 2FA and disallow tokens**, revoke any
   obsolete publish credentials, and end the local bootstrap session if no longer needed.

OIDC requires a supported npm CLI/cloud runner; provenance requires public source and package.
The pinned toolchain satisfies the current requirements. npm OIDC publishing does not authenticate
private dependency installation. Add only a separate read-only credential if private dependencies
are introduced later. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

Staged publishing was evaluated: Changesets 3 supports `publish --stage`, and npm supports human
2FA approval plus stage-only trust. This implementation uses the approved GitHub environment gate
and direct OIDC publishing. Switching to staged publishing needs a policy change and separate
finalization after npm approval; a successful stage is not a published release. See
[npm staged publishing](https://docs.npmjs.com/staged-publishing/).

## Ordinary stable release

Check the version PR's changelog, lockfile and CI for the merged commit. Publish only a clean
versioned commit without queued changesets. A human then runs:

```sh
gh workflow run publish.yml --repo lefthookhq/artifactkit --ref main \
  -f channel=latest -f commit=FULL_REVIEWED_COMMIT_SHA
```

Approve `npm-release` in GitHub after inspecting the plan. Dispatching while the branch moves
causes a safe failure; redispatch for a newly reviewed SHA. Do not point `latest` at a prerelease.

## Prerelease cycles and graduation

Clear pending stable work before starting a cycle. On `next`, set `baseBranch: next` and run
`npm run changeset -- pre enter next`. Commit that state. Add changesets and let version PRs
produce successive `-next.N` versions. Use the same protected workflow with `--ref next` and
`-f channel=next`. Never simply tag a stable semver as `next` and call it a prerelease.

Merge stable fixes from `main` into `next`; resolve package version/lockfile conflicts deliberately,
retaining the prerelease version/state and incorporating the actual source fixes. Changesets 3
stores already versioned prerelease notes in `.changeset/pre/`; do not delete those notes.

To graduate, suspend next publication, synchronize main, run `npm run changeset -- pre exit`,
restore `baseBranch: main`, and open a reviewed promotion PR to `main`. After merging exit intent,
let the main version PR remove prerelease state and generate the stable version/changelog. Review,
merge and publish `latest`. Synchronize/reset the next branch through reviewed changes before
starting another cycle. Avoid force-pushing shared next history. The next job rejects exit-state
manifests until a new valid cycle exists. See [Changesets prereleases](https://changesets.dev/guide/prereleases).

## Monitoring and recovery

```sh
gh run list --repo lefthookhq/artifactkit --workflow publish.yml
gh run view RUN_ID --repo lefthookhq/artifactkit
npm view @artifactkitdev/core dist-tags --json
npm view @artifactkitdev/core@VERSION version dist.integrity dist.attestations --json
```

Inspect the provenance source repo/workflow/commit against the approved SHA. npm's official
`npm audit signatures` verifies signatures/attestations in an isolated installed consumer, as in
the workflow. GitHub failure notifications are the default monitoring mechanism. A green version
workflow is not a publication; the publish run and registry receipt are the release evidence.

Registry verification retries **reads only** for up to ten minutes while the version, provenance
and channel tag become visible. Integrity/version/attestation-host mismatches, unexpected HTTP
responses and a changed `latest` baseline fail immediately. An existing bootstrap prerelease on
`latest` is tolerated only while unchanged; a preview cannot introduce or move that tag.

If a publish or read-back fails, inspect npm before retrying. The publish plan intentionally refuses
an already-published version. It cannot be overwritten. If npm succeeded but verification/tagging
failed, download the original plan artifact, verify its integrity against npm and its provenance,
then repair the GitHub tag/release record for the same SHA. Do not publish a new package version
just to repair metadata or force-move a tag. If a tag already exists, verify its target before using it.
If the version is bad, prepare a new patch version; deprecation/unpublish/dist-tag/trust changes need
specific human approval. Never automatically unpublish as rollback. Preserve failed-run evidence.

## Tooling maintenance

`miniflare` currently pins a vulnerable ws version. A narrow npm override pins its ws to 8.23.1;
remove the override once a patched upstream version resolves the advisory on its own. Dependabot
updates npm and Actions dependencies. Keep `.nvmrc`, CI matrix, npm pins and engine requirements
consistent, rerun both consumer and release-policy tests, and validate workflow syntax with
`actionlint` after workflow changes. No live publication is needed to test those controls.
