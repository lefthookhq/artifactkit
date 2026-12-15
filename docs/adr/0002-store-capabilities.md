# ADR 0002 — Store capabilities are declared, not assumed

**Status:** accepted · **Date:** 2026-11-27

## Context

Every storage backend a self-hoster might bring has different guarantees, and the differences are
exactly where artifacts get corrupted:

- **A hosted blob store without compare-and-set** (the original internal deployment used one): no
  atomic conditional write, but a single writer in practice.
- **S3 / R2**: read-after-write per key, but listings are eventually consistent; no conditional
  write except via object tags or DynamoDB locks.
- **Postgres**: real transactions and `update … where version = $n`. Everything you want.
- **SQLite / the filesystem**: atomic rename, no concurrency control across processes.

A design that says "the store guarantees the version guard" is wrong on three of those four. A
design that says "the guard is best-effort" is wrong on all four.

## Decision

`ArtifactStore` carries a `StoreCapabilities` descriptor:

```ts
interface StoreCapabilities {
  atomicConditionalWrite: boolean;
  consistentListings: boolean;
  transactionalBodies: boolean;
}
```

and `put(meta, { expectVersion })` is the conditional write. The use cases read the descriptor:

- `atomicConditionalWrite: true` → write directly, let the store refuse the stale write.
- `atomicConditionalWrite: false` + `Lock` port available → run the whole read-modify-write inside
  the lock; the domain's version guard still refuses stale callers.
- neither → the use case still checks, and the adapter's docstring must state the
  last-writer-wins window. A missing descriptor is a bug, not a default.

## Conformance

`tests/conformance.test.ts` runs the same six scenarios against every adapter, including
*"eight concurrent updates against version 1: exactly one wins, seven are conflicts"*. An adapter that
cannot pass does not ship. An adapter that passes with weaker cross-instance guarantees must say so in
its capability descriptor, and the README's adapter table tells operators what they are choosing.

## Consequences

- The failure mode is explicit: a multi-instance deployment on a store without compare-and-set gets
  documented last-writer-wins, not a silent overwrite buried in a retry helper.
- Adapter authors have a checklist instead of a guess.
- The descriptor is small on purpose. Anything more (retry semantics, pagination limits) belongs in
  the adapter's own documentation, not the shared contract.
