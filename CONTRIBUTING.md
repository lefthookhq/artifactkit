# Contributing

Small, focused, and tested. The bar is "a stranger can run this and an adapter author can trust the
contract", not "more features".

## Before you open a PR

```bash
npm ci
npm run typecheck     # separate from the tests on purpose
npm test
npm run test:package  # build, pack and install: public JS/type exports and CLI
```

Both, always. The test runner strips types and executes them, so a green suite can sit on top of a
red typecheck.

Use Node from `.nvmrc` and npm 12.2.3. `package-lock.json` is the only lockfile.
Add a Changeset for public changes with `npm run changeset`, selecting `@artifactkitdev/core`.
Read [the release runbook](docs/releases.md) for first publication, version PRs, approvals,
latest/next channels, agent responsibilities and recovery. A version PR prepares the release.
The separate publishing workflow releases it after human approval.

New modules usually belong in the existing package. Propose a separate package only when its
dependencies, owners or release cadence justify an independent boundary. Include exports/types,
files, README/license, dependency ranges and packed consumer tests. Keep an unapproved new
workspace package private: Changesets can otherwise discover and publish it incidentally.

## Where things go

- **A rule that must hold** (invariant, policy, dependency direction) belongs in `src/domain/` and
  gets a test that fails when it is broken. `tests/architecture.test.ts` is the model.
- **A new backend** is an adapter in `src/adapters/`, plus an entry in the parameterised list in
  `tests/conformance.test.ts`. If it cannot pass, the port is wrong — fix the port rather than
  adding an exclusion. Then state its `StoreCapabilities` truthfully.
- **A new tool** is a spec and a case in `src/mcp/tools.ts`; it uses a use case, never a store.
- **A new deployment** is an example plus a docs page, not a config option in the core.

## What will be declined

- Options that weaken the page contract (allowing remote images, loosening `connect-src`).
- Making the version guard optional.
- A vendor SDK inside `src/domain` or `src/application`.
- "Just works differently per backend" without a capability descriptor.

## Style

TypeScript strict, no `any` in `src/`, comments explain *why* a rule exists rather than what the
line does. Commit messages: one line of shape, then the reasoning if it is not obvious.
