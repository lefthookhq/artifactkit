# ADR 0015 — Versions as deltas

**Status:** proposed · **Date:** 2026-12-15

## Context

Every version of an artifact stores a complete HTML body, keyed `${id}/${version}` in the `BodyStore`
(`ports/index.ts`, `bodyKey` in `domain/artifact/artifact.ts`). An update that changes one paragraph of a 1.5 MiB page
writes another 1.5 MiB. The size limit applies to one page, not to the history, so history is unbounded in practice:
an artifact reached about 98 MiB across 66 versions in real use, and nearly all of it is bytes that already existed one
version earlier.

Four costs follow, in the order they hurt.

- **Storage.** Bodies dominate every adapter's footprint (memory, Postgres, Supabase, Cloudflare KV, files).
- **Hydration.** `Artifact.bodies()` returns one entry per version, and the aggregate is built with every body in hand
  (`VersionEntry.html`). Loading the artifact to publish version 67 means holding 66 pages.
- **Delete and migration cost.** A completeness sweep and a store migration both touch every byte.
- **Backups and egress** grow with the same number.

What does not hurt: bytes are not the problem at read time. Serving reads one version, nearly always the newest. The
design below has to leave that path fast.

`artifact_update` already accepts `edits: { oldStr, newStr }[]` (`applyEdits`, `artifact.ts`) as an alternative to whole
new HTML, so the kit already treats "version N is version N-1 plus a small change" as a first-class input. Today it
throws that structure away after computing the new full body.

## Decision

**Store a version as a delta against an earlier version of the same artifact, with a periodic full "keyframe" that
bounds how far a read has to walk. Verify every reconstruction with a content hash. Keep full bodies as a first-class
encoding so any store, and any existing data, keeps working unchanged. Do not deduplicate across artifacts.**

The rule in one sentence: **a version is either `full` or a `delta` whose base is the previous version, a chain never
exceeds a bound, and the reconstructed bytes must hash to the value recorded at write time.**

### 1. The patch format: offset operations, not `edits`

Considered: reuse `{ oldStr, newStr }[]`, or a compact patch.

| | `edits` (`oldStr`/`newStr`) | Offset operations (`{ at, del, ins }`) |
|---|---|---|
| Already validated and understood by the kit | yes | no (new, small) |
| Stores the removed text | **yes** (`oldStr` is the text, and must be unique) | no (`del` is a length) |
| Deterministic against a given base | needs uniqueness and order | yes (positions in the base) |
| Derivable when the caller sent whole HTML | needs a diff that also guarantees unique `oldStr` | any diff yields it |
| Size for a 2% replacement of a 1.5 MiB page | about 2x the change | about 1x the change |

**Decision: offset operations.** `edits` stay the *input* format of `artifact_update`; the kit converts to offset operations at
write time (it already located each `oldStr` to apply it, so the offset is free). When the caller sent whole HTML, the
kit derives operations with a diff.

```ts
/** One replacement against the base body: remove `del` UTF-16 code units at `at`, insert `ins`. Operations are
 *  non-overlapping and ascending by `at`; every `at` is a position in the BASE, so order of application does not matter. */
interface PatchOp { readonly at: number; readonly del: number; readonly ins: string }

interface DeltaBlob {
  readonly v: 1;
  readonly base: number;       // the version this applies to
  readonly baseSha256: string; // guards against applying to the wrong bytes
  readonly ops: readonly PatchOp[];
}
```

Offsets are UTF-16 code units because the kit is JavaScript and `String.slice` is the application primitive. A host
whose stored text type counts code points does not read the blob; the kit does. Operations never split a surrogate pair
(the encoder snaps to boundaries), and the round trip check below catches any miss.

**The diff** is deliberately modest: trim the common prefix and suffix, then split the middle on a coarse boundary
(tag boundaries for HTML, with a bounded line/chunk matcher), with a work cap so a pathological page degrades to a
`full` version rather than an expensive diff. An exact minimal diff is not the goal; "small enough to be worth it" is
(rule below). The format does not depend on the algorithm, so a better diff can ship later without a migration.

**Compression** (deflate on the stored blob) is orthogonal and left to the adapter or the platform (Postgres TOAST,
object-store compression). It is not part of this ADR's format. The size model shows it multiplies, not replaces.

### 2. Per-version metadata and the store port

```ts
interface VersionSummary {
  // existing members unchanged: version, bytes, createdAt, createdBy
  readonly encoding?: 'full' | 'delta';   // absent reads as 'full': every version stored before this ADR
  readonly base?: number;                 // delta only: the version it applies to (always version - 1 in this ADR)
  readonly sha256?: string;               // hex of the FULL reconstructed body; absent only on legacy versions
  readonly storedBytes?: number;          // what the blob occupies, for accounting and the keyframe trigger
  readonly blobKey?: string;              // the key holding this version's blob; absent means `${id}/${version}` (legacy)
}
```

`bytes` keeps meaning the **logical** size, so limits, listings and the `bytes` field in tool results are unchanged.

**Reading and writing do not change the `BodyStore` contract; reclaiming space adds one optional method.**
`put(key, string)` and `get(key)` already hold a string; a delta is a string (the
JSON of `DeltaBlob`). A store therefore needs no capability to hold deltas, and a store that cannot or should not
(a host's own adapter, a store that runs server-side search over bodies) keeps working because **the kit only writes
deltas when `deps.deltas` is set** and the adapter has not declared `StoreCapabilities.keepsDeltas: false`.
Compaction, expansion and retention must delete one blob, and `removeArtifact(id)` deletes all of an artifact's bodies,
so the port gains an **optional per-key deletion and key listing**, additive like `putWithBodies`:

```ts
interface BodyStore {
  // put, get, removeArtifact unchanged
  /** Delete one body. Idempotent: a missing key is not an error. Returns whether something was removed. */
  remove?(key: string): Promise<boolean>;
  /** List the keys under an artifact's prefix (`${id}/`), so unreferenced blobs can be found and collected. */
  listKeys?(id: ArtifactId): Promise<string[]>;
}
interface StoreCapabilities { readonly removesBodies?: boolean }   // true when `remove` and `listKeys` are both implemented
```

Adapters implement both in PR 6 (memory, Postgres and Supabase: a `DELETE` by key and a `SELECT` by key prefix; files and fs: unlink and a directory read; KV: `delete` and `list({ prefix })`).
A store without `remove` and `listKeys` can still read and write deltas, but **compaction, expansion and retention refuse to run on it**
(`unsupported`) rather than leave both encodings in place and report success; it can only shed history by deleting the
whole artifact. Retention's prefix delete is a loop of per-key removes, each of which is idempotent so an interrupted
prune resumes.

Backward compatible in both directions: old data reads as `full`; a new kit with deltas off writes exactly what it wrote
before, plus the `sha256` field.

Delta blobs live under their own key, `${id}/${version}.d1`, and full bodies under `${id}/${version}` as today. Two keys
(rather than overwriting one) are what make re-encoding crash-safe (section 6): the old body stays until the metadata that
points at the new one has committed. Both fall under the existing `removeArtifact(id)` prefix sweep.

**Reads move above the port.** A new application service owns decoding:

```ts
readVersionBody(deps, meta, version): Promise<string>   // full: get + (if sha256) verify. delta: walk to the nearest
                                                        // full, apply ops forward, verify each step's baseSha256, verify the result.
```

Everything that reads a body today goes through it: serving, `artifact_get`, restore, search scan (`adapters/search/scan.ts`),
export, diff, webhooks that include HTML. This is the single largest piece of the work (PR 3), and it is worth doing even
if deltas never ship: it removes "load every body to publish" (the hydration cost above) by letting the aggregate carry
only the head body.

### 3. When to write a keyframe

Writing version N (with `deps.deltas` set), the encoder stores a **full** body when any of these holds, else a delta
against N-1:

1. N is 1, or N-1 is not available as a verified body (never delta against something unverified).
2. **Chain length**: the number of deltas since the last full is at least `maxChain` (default **15**, so a keyframe at
   least every 16th version).
3. **Cumulative size**: the delta bytes since the last full would exceed `keyframeRatio` (default **0.5**) of that full's
   `storedBytes`. At that point a fresh keyframe is already cheaper than carrying the chain.
4. **Not worth it**: this delta would be larger than `minGain` (default **0.6**) of the full body. A rewrite of most of
   the page is stored as a full version, which also resets the chain.
5. **Round-trip failure** (section 5, "write path").

Defaults are chosen from the size model below, not guessed. They are configuration (`deps.deltas`), not format.

### 4. Reading: bounded chain, hashes, and a cache

- **Bounded cost.** A cold read of version N applies at most `maxChain` deltas: at most 16 blob reads and 15 patch
  applications. The patch application is a slice-and-concatenate over the base; at 1.5 MiB it is expected to be
  milliseconds each, **to be measured** in PR 4 before the default is fixed.
- **Hash on every reconstruction.** Each step checks `baseSha256` before applying; the final body is checked against
  `VersionSummary.sha256`. A mismatch is a `corrupt` error (new `DomainErrorCode`, HTTP 500, no body or hash in the
  response), logged with the id and version, never a silently wrong page.
- **Cache the head.** Serving reads the newest version, so the reconstructed body is cached in a small byte-bounded LRU
  keyed `${id}/${version}/${sha256}`. Versions are immutable, so there is **nothing to invalidate**; a new version is a
  new key, and the write path primes the cache with the body it already holds in memory. A cold start after a deploy
  pays one reconstruction per artifact, then none. The cache is per process (per isolate on Workers) and an optional
  `BodyCache` port lets a host use a shared one. Default size 32 MiB, configurable; the cache is a latency tool, never
  a source of truth.
- **Share and serve latency stays bounded** by the chain bound plus the cache: the worst case is the cold path above;
  the common case is a memory hit. Nothing about delta storage puts a delta walk on an anonymous reader's hot path more
  than once per process per version.

Considered and **rejected for now: reverse deltas** (store the newest as full and rewrite the previous one as a delta
against it, as RCS does). It makes the head read O(1) with no cache, but it rewrites an old, already-committed blob on
every update, breaks the "a version's bytes never change" property that the cache, the hashes, backups and the
concurrency story all lean on, and doubles the writes. Forward chains plus a head cache give the same latency without
mutating history.

### 5. Write path, concurrency and failure modes

**Write path** for update to N, in order:

1. Read the base (N-1) body (cache hit in the common case) and verify it against its `sha256`.
2. Compute the new full body (from `edits` or whole HTML) and its `sha256`. Enforce the page limits on the **full** body
   exactly as today.
3. Choose full or delta by section 3. For a delta, build the ops, then **apply them to the base in memory and compare
   the hash**. Any difference stores a full version and records a counter; a delta that does not round-trip is never written.
4. `BodyStore.put` the blob, then commit metadata with the existing `expectVersion` guard (or `putWithBodies` on
   adapters that have it, which makes steps 4 and 5 one operation).

| Failure | What happens | Why it is safe |
|---|---|---|
| **Concurrent updates** | Both writers computed against the same base. The `expectVersion` guard lets one commit; the other gets the existing conflict error and recomputes. | A delta names its base **version and base hash**, and is only committed while that version is still the head. It can never land on different bytes. |
| **Loser's blob left behind** | A `put` that lost the race leaves an orphan, as full bodies do today. | The `${id}/${version}.d1` key is only read if the committed metadata says `delta`. A *plain* `BodyStore` can still have the loser's `put` land after the winner's, overwriting the same key. Today that serves the wrong page silently; with hashes it is detected as `corrupt`. Adapters with `putWithBodies` are not affected. |
| **Corrupt or missing blob in a chain** | The version and every later version in the same segment (up to the next keyframe) fail with `corrupt` / `not_found_version`. Versions before the segment and the keyframe itself are unaffected. | Segments are independent: the damage is at most `maxChain` versions. The head being unreadable is the visible case, so the **head's segment root and the head are verified on write**, and `artifactkit verify <id>` walks everything. |
| **Deleted base** | Same as a missing blob. Only retention or an operator deletes bodies, and retention re-keyframes first (below). | Nothing in normal operation deletes a body a later version needs. |
| **Truncated or tampered delta** | Fails the `baseSha256` or final hash check. | Hash on every step. |
| **`restore(k)`** | A restore is an ordinary new version whose content equals version k. It is encoded like any update: delta against N, or a full if the rules say so. | No special case; restore reads k through `readVersionBody` (which verifies it) and writes N+1. Pointing N+1 at k as a base is a possible later optimization, not part of this ADR. |
| **KV-style eventual consistency** | A just-written base may not be visible at another edge for a while. | The write path reads its base through the cache it primed; a cold reader of a very new delta can see `not_found` once and retry, which is the same exposure a new full body has today. |
| **Clock, ordering** | None: versions are integers under the existing guard. | |

### 6. Migration of existing full bodies

Existing data is `full` with no `sha256`, and stays valid forever. There is no flag day and no required migration.

- **New writes** after `deps.deltas` is enabled encode per section 3. The first write on an old artifact computes and
  records the `sha256` of the base it reads, and deltas against it, so history thins out from the head onward.
- **Lazy re-encode.** A `compactArtifact(deps, id)` use case (and a CLI / maintenance tool that loops over artifacts with
  a rate limit) re-encodes old full versions oldest-first. It is **never lossy and never destructive until proven**:

  0. **plan first.** Compaction does not convert versions one at a time. It plans the artifact's whole layout by
     walking history oldest-first with the section 3 rules, treating existing deltas as fixed, and keeps a version
     `full` (as a keyframe) whenever converting it would give it, or any version that already depends on it, a chain
     longer than `maxChain`. Converting v2 when v3 to v17 are deltas on top of it would make a 16-delta chain, so v2
     stays a keyframe. A version is converted only if the planner's resulting depth for every dependent is within
     the bound, and the same check runs again at commit time;
  1. read version k (full) and k-1 (verified); compute `sha256(k)`;
  2. build the delta, apply it to k-1, compare to `sha256(k)`;
  3. `put` the delta at `${id}/${k}.d1`;
  4. commit metadata (`encoding: 'delta'`, `base`, `sha256`, `storedBytes`) with the `expectVersion` guard **and the
     layout guard below**, which fail harmlessly if someone published or re-encoded meanwhile;
  5. only then delete the old full key `${id}/${k}`.

  A crash between any two steps leaves either the old state or a fully valid new state plus an orphan blob that the
  next pass or the delete sweep removes.

  **Layout guard.** Re-encoding changes how existing versions are stored without changing `version`, so `expectVersion`
  cannot detect it, and a writer that loaded metadata before a compaction would otherwise persist its stale snapshot and
  restore `encoding: 'full'` for a key that has been deleted. `ArtifactMeta` therefore carries a `layoutRev` counter,
  incremented by every commit that changes any version's `encoding`, `base`, `sha256` or `storedBytes` (compaction,
  expand, re-keyframe, retention). **Every metadata commit** (update, restore, share, unshare, and compaction itself)
  passes `expectLayoutRev` alongside `expectVersion`; a mismatch is the existing conflict error, and the caller reloads
  and retries. Adapters implement it in the same conditional write they already use for `expectVersion` (for Postgres,
  one more predicate on the `UPDATE`); a store that cannot declares `keepsDeltas: false`, which is what keeps compaction
  and deltas off it. A test interleaves an update that loaded metadata before compaction with a compaction that
  commits first, and asserts the update retries and no stale `encoding` is ever persisted.

  **Generation keys (no cleanup can destroy a later operation's body).** Cleanup deletes by key, so two overlapping
  transitions could each delete what the other just made active (compaction commits `delta` and pauses; expansion
  writes the full body, commits `full`, deletes the delta; compaction resumes and deletes the full body: both guards
  passed and neither representation is left). The rule that prevents it: **a blob is never written to a key that an
  earlier operation may later delete.** Every re-encoding writes to a new, generation-specific key,
  `${id}/${version}.g${layoutRev}.${nonce}` where `layoutRev` is the value the commit will carry and `nonce` is random per
  attempt (so two attempts that loaded the same `layoutRev` never share a key, and a losing attempt's late `put` cannot
  overwrite the winner's blob; the loser's key is simply an orphan), and the version's metadata
  records it as `blobKey` (absent means the legacy `${id}/${version}`). Step 5 deletes **only the exact key the
  superseded metadata named**, never a key derived from the version number. In the interleaving above, expansion writes
  `.g<n+1>.<nonce>`, compaction's cleanup deletes the legacy full key it replaced, and the active body is untouched. Two
  concurrent transitions are also serialized by the layout guard, so one of them loses and retries from fresh metadata.
  Orphans (a lost attempt, or a crash between the blob write and the metadata commit, where the random nonce
  exists only in the body store) are found by **listing the artifact's keys** (`listKeys`) and subtracting every key the
  metadata references. A listed key is collected only when its generation is **at most the current `layoutRev`**: an
  attempt that loaded revision `r` writes generation `r+1`, so once the artifact has reached `r+1` or beyond its commit
  can no longer succeed and its blob is garbage, while a blob of generation `current+1` may belong to an attempt still
  in flight and is left alone until the next layout change. No timers or leases are involved. The delete sweep still
  removes everything under the prefix. (This supersedes the `.d1` suffix named earlier, which was a fixed key per encoding; the
  suffix is now `.g<rev>` for any encoding.) A test interleaves compaction with expansion, re-keyframing and retention at every
  step boundary, **including two attempts that loaded the same `layoutRev` and write before either commits**, and asserts
  the active version always reads.

  **Readers in flight.** The new encoding is always committed (step 4) before the old key is deleted (step 5), so a
  reader that loaded metadata earlier can find the key its metadata names gone. `readVersionBody` therefore treats a
  missing blob as "metadata may be stale": it reloads the artifact's metadata once and retries with whatever encoding
  that now declares, and only a second miss is reported (`not_found_version` or `corrupt`). Because the replacement is
  already committed when the old key disappears, one reload is always enough and no waiting period is needed. The same
  rule covers the reverse transitions (`expand` and the re-keyframe done by retention). A test pauses a reader between
  its metadata load and its body read while compaction runs to completion. Re-keyframing (retention, below) is the same dance in the other direction.
- **Reads never rewrite.** A GET that finds a legacy version does not re-encode it; serving paths may be read-only.
- **Opt-in, then default.** `deps.deltas` is off in the first release (byte-identical default, golden tests), on by
  default in the next major.
- **Rollback.** Turning the option off stops new deltas; existing deltas keep reading. `compactArtifact({ mode: 'expand' })`
  turns every delta back into a full body, by the same verified steps, for a host that wants to leave.

### 7. Delete, retention and the completeness sweep

- **Delete completeness.** Without cross-artifact sharing (section 8) every body, full or delta, lives under the artifact's
  own `${id}/` prefix, so `removeArtifact(id)` and the sweep in `application/artifacts.ts` are unchanged. The sweep's
  accounting should count blobs, not versions, because an artifact may briefly hold both a full and a delta key for one
  version during compaction. A test asserts that nothing under the prefix survives a delete.
- **Retention.** Pruning is **prefix-only**: "keep the latest M versions" drops versions `1..K-1` and keeps `K..N`. A
  delta chain never reaches forward, so dropping a prefix only endangers the oldest retained version K if K is a delta
  whose base is being dropped. Therefore: **before any body below K is deleted, K is re-keyframed** (read verified,
  `put` full, commit metadata to `encoding: 'full'`, delete `${id}/${K}.d1`), and retention fails closed if that does not
  verify. Later versions need nothing. Dropping from the middle is not offered.
- **The retention boundary is published, not implied.** Re-keyframing K and then deleting the prefix is not enough if
  compaction can run in between: it could convert K back to a delta against the still-present K-1, and the prefix delete
  would then remove a required base. So `ArtifactMeta` carries `retainFrom` (the oldest version that is kept; absent
  means 1). Retention commits **in one guarded write**: K re-keyframed (`encoding: 'full'`, new generation key), `retainFrom = K`,
  `layoutRev` bumped, and the summaries below K marked pruned (reading one answers `not_found_version`, as a version that
  never existed does). Only after that commit does it delete the bodies below K, one idempotent `remove` at a time, so
  an interrupted prune resumes from the boundary. **The planner and every commit-time check treat `retainFrom` as a
  floor**: no version is ever encoded as a delta whose base is below it, and a compaction whose plan predates the
  boundary fails the layout guard and re-plans. Cleanup of a retention pass deletes only keys below the published
  boundary, so no later compaction can need them. A test interleaves retention with compaction at every step and asserts
  every retained version reads and no body below the boundary is referenced. What a host does with the metadata of pruned
  versions beyond marking them (keeping the summary for history views, dropping it) is its own retention rule.

### 8. Deduplicating shared content across artifacts: rejected

Considered: content-addressed blocks (chunked by content hash) shared across artifacts, so a template reused by many
pages is stored once.

**Recommendation: reject.**

- **The gain is small once deltas exist.** The 98 MiB case is one artifact's history, not many artifacts' common bytes,
  and deltas capture it. What remains shared across artifacts is a header and a stylesheet, tens of KiB.
- **It breaks the isolation the kit sells.** Shared blocks need reference counts and garbage collection across owners;
  "delete this artifact" stops being "remove one prefix" and becomes a distributed refcount decrement. Delete
  completeness (ADR 0001's rule, and this repo's sweep) gets materially harder to prove.
- **It leaks existence.** Content-addressed upload is a classic oracle: a write that is fast, or smaller, tells the
  uploader that someone else already stored those bytes. In a multi-tenant host that is a cross-owner information leak.
- **Adapter surface.** It needs a block table and atomic refcounting in every adapter, including KV, which has neither.

If storage per owner still matters after deltas, use the platform's own compression or object-level dedupe underneath an
adapter, where the host controls tenancy. Revisit only with measurements.

### 9. Adapters affected

| Adapter | Change |
|---|---|
| Memory | Implement `remove` and `listKeys`; read through `readVersionBody`; conformance suite gains the delta cases. |
| Postgres, Supabase | None to the schema: bodies are text keyed by string, and the new key suffix is a string. Add `storedBytes`, `encoding`, `base`, `sha256` to the version metadata (an additive migration, or already inside the JSON the adapter stores). Verify nothing runs SQL over body text; if it does, it goes through the service. |
| Cloudflare KV | Value size and eventual consistency (section 5); the chain bound keeps reads at most 16 `get`s. |
| Files, fs, docstore | Same string port; compaction frees real disk. |
| Search scan | Reads bodies through `readVersionBody` (it must not `get` a `${id}/${v}` key directly). |
| A host's own `BodyStore` | Unchanged; works with deltas off, and with them on as long as it stores arbitrary strings under arbitrary keys. A store that cannot declares `keepsDeltas: false`. Without `remove` and `listKeys` it cannot compact or prune. |

## Size model

Assumptions, stated so they can be checked: one artifact, **66 versions of a 1.5 MiB page**, each update changing **1% to
3%** of the page (average 2%, so 30 KiB of new text). With offset operations the delta stores roughly the inserted text
plus a few bytes per operation, so about **31 KiB** on average (range about 16 KiB to 47 KiB). Hash and metadata are
negligible. Today's cost is `66 x 1.5 = 99.0 MiB`, matching the observed 98 MiB.

| Policy | Keyframes | Delta bytes | Total | Versus today | Worst cold read |
|---|---|---|---|---|---|
| Full bodies (today) | 66 | 0 | 99.0 MiB | 1x | 1 read |
| Delta, keyframe every 8 | 9 | 57 x 31 KiB = 1.7 MiB | 13.5 + 1.7 = **15.2 MiB** | 6.5x smaller | 8 reads, 7 patches |
| **Delta, keyframe every 16 (default)** | 5 | 61 x 31 KiB = 1.8 MiB | 7.5 + 1.8 = **9.3 MiB** | **10.6x smaller** | 16 reads, 15 patches |
| Delta, keyframe every 32 | 3 | 63 x 31 KiB = 1.9 MiB | 4.5 + 1.9 = **6.4 MiB** | 15x smaller | 32 reads, 31 patches |
| Every 16, plus deflate (about 4x on HTML, a platform choice) | | | about 2.3 MiB | about 43x smaller | same |

Two things the table shows. Keyframes dominate what is left: at every 16, 7.5 of 9.3 MiB is keyframes, so the keyframe
interval is the lever, and the cumulative-size trigger (section 3, rule 3) exists to stop the chain from outgrowing it.
And the read-cost column is why 16 is the default and 32 is not: the latency bound is the product's, the bytes are the
host's, so both are configuration. Cumulative drift is not the limit here: 15 edits at 2% each drift at most about 30% of
the keyframe, under rule 3's 50%.

A page that is rewritten (a redesign at version 40) hits rule 4, writes a full version, and resets the chain, so the
model degrades gracefully toward today's cost, never above it by more than the metadata.

## Consequences

- Storage for edit-heavy artifacts drops roughly an order of magnitude with no change to what a client sees: `bytes`,
  version numbers, URLs, share links and restore behave as before.
- Publishing no longer needs every historical body in memory; that is the hydration win and it lands before any delta.
- Reads gain a verification step and, on a cache miss for a delta version, a bounded walk. Hashing a 1.5 MiB body is
  fast (Web Crypto `SHA-256`, available in Node and Workers) but not free; it is one hash per reconstruction.
- **New failure class.** A corrupt blob can now make several later versions unreadable instead of one. The mitigations
  are the segment bound, per-step hashes, round-trip on write, and a verify tool. This is the real cost of the design
  and is why the keyframe interval is a configuration, not a constant.
- The aggregate and every body-reading call site change. That refactor (PR 3) is the riskiest step and ships first,
  behind unchanged behaviour.
- **Unknowns.** (a) Real patch-application time at 1.5 MiB on Workers; measured in PR 4. (b) Real edit sizes: if agents
  usually rewrite the whole page through `html`, the encoder's diff quality decides the saving, and a first measurement on
  production-shaped histories should decide the defaults before they are fixed. (c) Whether any adapter runs SQL over body
  text; to be confirmed per adapter in PR 3. (d) How hosts account storage: `storedBytes` is new and additive.

## Alternatives considered

- **Do nothing; cap the number of versions.** Cheap, and it deletes history people use to compare and restore. Retention is
  still wanted (section 7) and composes with deltas; it is not a substitute.
- **Compress each full body.** Worth doing and orthogonal (platform level). It takes about 4x; deltas take about 10x
  before it, and they multiply. Compression alone leaves hydration and egress as they are.
- **Delta against the keyframe (star topology), not the previous version.** Reads need one base plus one delta, but each
  delta grows with distance from its keyframe (after 15 edits at 2% it is around 30% of the page), which erases the saving.
  Chains keep every delta small at the cost of a bounded walk, and the cache removes the walk from the common path.
- **Reverse deltas.** Rejected above: mutates committed history.
- **Use a general binary delta (xdelta, bsdiff, a git-style packfile).** Smaller, but a native or large dependency in a
  kit that has none, and opaque to debug. The offset format is a dozen lines to apply and inspect.
- **Store only `edits` and replay from version 1.** Unbounded read cost and `edits` that are not unique against a base
  they were not written for. The keyframe bound is the point.
- **Cross-artifact dedupe.** Rejected above.

## Implementation notes

Ordered PRs, each independently releasable, each leaving the default behaviour byte-identical (golden tests). Sizes: S
under 150 lines, M under 500, L over.

1. **Record hashes (additive).** `VersionSummary.sha256`, `storedBytes`, `encoding` (always `full`); written on every new
   version; reads that find a `sha256` verify it. `corrupt` error code. S.
2. **Patch codec.** `PatchOp`, `DeltaBlob`, `encodeDelta` / `applyDelta`, the bounded diff with its work cap, surrogate
   snapping. Pure functions with property tests. M.
3. **Reads above the port.** `readVersionBody`; the aggregate stops carrying every body; serving, get, restore, search scan,
   export and webhooks go through it; memory, Postgres, Supabase, KV, files and fs conformance. No delta yet. L, the
   riskiest, valuable on its own.
4. **Write path.** `deps.deltas`, keyframe rules, round-trip check, `${id}/${v}.d1`, `StoreCapabilities.keepsDeltas`,
   `corrupt` handling, measurement of patch time and the defaults it implies. L.
5. **Head cache.** `BodyCache` port, the in-process LRU, priming on write, optional host cache. M.
6. **Compaction and retention.** `compactArtifact` (`delta` and `expand` modes), a maintenance command and `verify`, and
   `pruneVersions` with re-keyframe-first, and the whole-layout planner; `layoutRev` / `expectLayoutRev` in the memory and
   Postgres stores. M.
7. **Adapter conformance and docs.** The delta conformance suite for every adapter, the tools and docs updates
   (`docs/architecture.md`, `docs/native-stores.md`), the delete-sweep accounting. M.
8. **Default on** in the next major. S.

### Tests plan

- **Codec properties:** for random base and random edit sets (including multi-byte characters and surrogate pairs, empty
  inserts and deletes, edits at both ends), `apply(base, encode(base, next)) === next`; ops are ascending and
  non-overlapping; the work cap degrades to `full`.
- **Golden:** with `deps.deltas` unset, every tool result, stored key and metadata field equals today's, apart from the
  additive `sha256` / `storedBytes`.
- **Chain and keyframes:** each of the five keyframe rules, exercised alone; chain never exceeds `maxChain`, including
  after compaction of a legacy history (the v1/v2 full then v3 to v17 delta case keeps v2 as a keyframe); a large
  rewrite resets it.
- **Corruption injection:** flip a byte in a delta, truncate one, delete a base, swap two blobs: each yields `corrupt` or
  `not_found_version`, never a wrong page, and neighbouring segments still read.
- **Concurrency:** two updates against one head: exactly one commits, the other recomputes, on a plain `BodyStore` and on
  a `putWithBodies` adapter; the loser's late `put` is detected, not served.
- **Restore:** restore of a keyframe, of a delta version and of a pruned-and-rekeyed version round-trips byte for byte.
- **Delete sweeps:** after delete nothing remains under the artifact's prefix, including `.d1` keys and orphans from a
  simulated crash in each compaction step.
- **Orphans:** a crash after the blob write and before the commit leaves a key that the next pass collects once the
  layout has advanced and does not collect while it could still be committed.
- **Retention:** pruning a prefix re-keyframes the oldest retained delta first; a forced failure of that step leaves
  history intact.
- **Migration:** a legacy fixture (the existing `tests/fixtures/schema-v1-postgres.sql` shape) with 66 full versions:
  compaction in both modes is byte-identical on read, crash injection between each step, `expand` restores the original.
- **Cache:** bounded by bytes, no stale read possible after an update, primed on write.
- **Size:** a synthetic 66 x 1.5 MiB history at 1% to 3% edits stores at no more than a tenth of the full size at the
  default interval (the model's 10.6x, with margin), asserted so a regression in the diff shows up.
