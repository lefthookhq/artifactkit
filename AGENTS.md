# Agent instructions

Read `CONTRIBUTING.md` and `docs/releases.md` before changing package/release behavior.

- Keep the existing single-package boundary unless a reviewed proposal justifies another package.
  Add adapters/subpaths before introducing workspaces or new release tooling.
- Use npm and the `.nvmrc`/`packageManager` toolchain. Do not add another lockfile or publish token.
- Add a Changeset using `@artifactkitdev/core` for public behavior changes. Prefer Changesets-generated
  version/changelog PRs; do not manually increment versions.
- Verify `npm run typecheck`, `npm test`, and `npm run test:package`. Release tests include real
  Changesets prerelease/graduation exercises with no registry mutations.
- Agents may create package changes, release PRs and monitoring reports. They may not publish,
  dispatch the publishing workflow, approve a release environment, claim a scope, create npm trust,
  change registry permissions/tags or unpublish without explicit approval for that operation.
  Acting through Sean's account does not turn an agent action into a human approval.
- Before proposing another package, document its users/dependencies/compatibility and why a subpath
  is insufficient. Keep new workspace packages private until publication is explicitly approved.
  Every new npm package needs its own approved bootstrap and trusted publisher.
- Monitor with `gh run list/view` and `npm view`, checking the exact version, tag, integrity and
  provenance. Report registry success separately from GitHub release-record failures.
- Never add dependencies on Left Hook/Frigg infrastructure to the public package or release path.

Sean confirmed ownership of artifactkit.dev and the artifactkitdev npm organization on 2026-12-02.
The approved package is @artifactkitdev/core. First publication and trusted-publisher setup still
require specific approval; securing the domain and scope does not authorize publishing.
