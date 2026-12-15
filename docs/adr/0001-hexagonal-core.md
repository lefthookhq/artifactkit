# ADR 0001 — Hexagonal core with DDD aggregates

**Status:** accepted · **Date:** 2026-11-27

## Context

The system started as a single-tenant internal tool with a concrete stack: a hosted blob store for
storage, a hosted auth provider for identity, a React framework for the viewer. Every one of those is a reasonable choice and none of them is
universal. Publishing the same code would have made "self-hosted" mean "install our stack".

Two forces push in opposite directions:

- the page contract (CSP, sandbox, what an agent may emit) is genuinely opinionated and must not be
  configurable into uselessness;
- the surroundings (storage, signing, identity, realtime) must be entirely replaceable.

## Decision

Hexagonal architecture with DDD aggregates:

- `domain/` holds the aggregates (`Artifact`, `CommentThread`) and the policies (`validatePage`,
  `artifactCsp`, `bindAnchor`). No I/O, no framework, no clock or RNG of its own — they are injected.
- `ports/` holds the interfaces the core needs, including `StoreCapabilities`.
- `application/` holds use cases that orchestrate exactly one aggregate per call.
- `adapters/` and `http/` hold everything that knows about a vendor or a protocol.

The rule is enforced by `tests/architecture.test.ts`, not by convention: `domain/` may not import
from outside itself, and `application/` may not import adapters.

## What is deliberately NOT abstracted

- **The page contract.** Which hosts may serve a script, what the CSP says, what counts as a valid
  page: this is the product. It is domain logic and it is not an adapter. Deployments can tighten
  limits, not remove them.
- **The version guard.** Optimistic concurrency is an invariant, not a backend feature. Adapters
  declare whether they can enforce it atomically; the answer changes *how* it is enforced, never
  *whether*.
- **The anchor id function.** Content-derived identity is what makes comments survive a re-publish.
  A different scheme would be a different product.

## Consequences

- Adding a store is ~100 lines plus a conformance-suite entry. Adding a vendor to the domain is
  impossible, which is the point.
- Some ceremony: a published artifact touches two stores (bodies, metadata) and the ordering matters
  (bodies first). That ordering is documented in the use case, not hidden in an ORM hook.
- Tests run in ~200ms with no containers, and the same suite proves every adapter.
