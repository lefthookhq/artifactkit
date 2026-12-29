# ADR 0017 — Guest identity, sessions, edits as suggestions, and database isolation for the guest path

**Status:** proposed; section 3 (guest edits are suggestions) and `editMode` implemented, opt-in · **Date:** 2026-12-16

> **As implemented (2026-12-27).** The `suggest` default for an `editor` grant applies only when `Deps.suggestions` is set,
> so a host that upgrades and changes nothing keeps today's behaviour. The host says who is a guest through
> `suggestions.identify`. Guest sessions, the guest database role and row-level security are not implemented.

Extends ADR 0013 (guest collaboration and guest agents) and ADR 0016 (send to agent). Builds on 0004 (email gate),
0006 (roles), 0009 (invites), 0010 (agent-authored comments) and 0011 (policy ports, write gate). Amends 0013 (f) and
its PR 8: guest proposals become suggestions. Nothing here changes a default; every new field is additive and closed.

## Context

ADR 0013 decided what a guest and a guest's agent may do and how authority is computed: per-grant `AgentAccess`,
`agentMaxRole`, authority read live per call, a tool list per principal, OAuth through the host's authorization server
and keys as a fallback. It deliberately left the host to "establish a verified email" and to keep the guest as a contact.
Building it against a real host showed five gaps that every host will hit, so they belong in the kit rather than in each
host's private code.

1. **There is no contract for proving an address once.** `requestCode`/`checkCode` (ADR 0004) prove an address **for one
   artifact**. A guest who connects an assistant is not on one artifact: they sign in once and the grants decide the rest.
   A host that reuses `checkCode` makes the guest sign in per artifact, or invents its own challenge store. The reference
   adapter also stores the code as an unkeyed SHA-256 of `artifactId|email|code`: six digits are recoverable from a
   database dump by brute force in well under a second.
2. **A guest has no state of its own.** ADR 0013 emits a `GuestIdentity` record and a hook, and leaves persistence to the
   host. The kit's authority check therefore cannot ask the questions every operator needs answered per call: is this
   person blocked, has this session been signed out, was this guest erased. Without a port, "revoke everything for this
   person" is only possible by walking tokens.
3. **Guest edits have two review paths.** ADR 0013 (f) defines `Proposal` (a separate record, three owner tools, its own
   expiry) and ADR 0016 defines `Suggestion` (a comment carrying edits, one accept path, one preview, one set of events).
   They are the same act: someone without publish rights proposes a patch and a person with them decides. Two queues double
   the review chrome and the places a bug can publish unreviewed text.
4. **A grant never ends, and a guest's agent reads other guests' words.** `AccessSettings.grants[]` has no expiry, so access
   lasts until someone remembers to remove it. And a guest agent that reads "the comments" reads other guests' text, which is
   a prompt-injection channel from one guest to another guest's agent. The kit's default is **one trust boundary per
   artifact**: everyone invited, and their agents, sees every comment on it, and every guest-authored field is marked
   untrusted in tool output. A host that wants narrower visibility implements it in its own policy; the kit does not
   ship a setting for it, and the residual risk is stated, not hidden (threat table).
5. **The guest path has no data-layer isolation story.** The Postgres adapter assumes one trusted connection. A guest
   endpoint is the most exposed code that touches the store, so a host wants its database user to be able to do only what
   the guest tools do, for the holder in the verified token. The kit already generates the schema DDL
   (`postgresSchemaSql`); it can generate the role too.

The decisions below are small, additive and host-neutral. They are ordered so the first can ship without the rest.

## Decision

**(1) Grants gain an expiry and an edit mode. (2) Two small ports, `GuestIdentityVerifier`
and `GuestDirectory`, define how an address is proved once and how a guest and their sessions are consulted per call;
the guest principal resolves through them. (3) Guest edits are suggestions: ADR 0013's `Proposal` is removed in favour
of ADR 0016's `Suggestion`, with no separate audience. (4) The Postgres adapter can generate a least-privilege guest
role with row-level security keyed to a transaction-local holder, and a functions-only write path. (5) Guest
operations are visible to the write gate and the event sink without changing any existing default.**

### 1. Grant fields: expiry and edit mode

All optional, all additive to `normaliseAccess`/`readAccess`, absent reads as today's behaviour.

```ts
interface Grant {                       // existing: email, role, agent?: AgentAccess (ADR 0013)
  readonly expiresAt?: string;          // ISO instant. A grant whose time has passed grants nothing: role 'none'.
  readonly editMode?: 'suggest' | 'direct';   // default 'suggest'. Applies to every credential of this grant, human or agent.
}
```

- **Expiry** is evaluated in `levelFor` with the injected clock, per call, so no sweeper is needed for correctness. An
  expired grant is indistinguishable from a removed one to the holder (same `not_found`). Hosts may offer a default
  length and a reminder; the kit supplies the field and the check, and emits `grant.expired` the first time a call
  observes one (best effort).
- **`editMode`** answers "may this guest edit, or only propose": `suggest` (default) routes any edit by this grant to a
  suggestion (section 3); `direct` is the existing ADR 0006 direct update and, for an agent, ADR 0013's three owner
  choices still apply. ADR 0013's `AgentAccess.approval` stays for compatibility and is **derived**: an agent's edits need
  approval when `agent.approval` is true **or** `editMode` is `suggest`. Direct edit therefore needs `editMode: 'direct'`
  **and** `approval: false`; the human guest's mode is never looser than the agent's.
- **Comment visibility is one trust boundary per artifact.** Anyone whose grant reaches an artifact, and their agent, reads
  all of its comments and suggestions, including other guests' and their agents'. There is no per-guest narrowing in the
  kit. The cost is cross-guest prompt injection (a comment can carry instructions meant for another guest's agent); it is
  mitigated, not removed, by marking every guest-authored field `trust: 'untrusted'` in tool results, static tool
  descriptions (section 4a), a forced agent origin and bylines that show a display name only. A host that needs narrower
  visibility adds it to its own `ArtifactPolicy` or read model; the kit's SQL view in section 4 then must be replaced by
  the host's.

### 2. Identity once: `GuestIdentityVerifier` and `GuestDirectory`

```ts
/** Proves control of an address once, for a purpose, independent of any artifact. */
interface GuestIdentityVerifier {
  begin(input: { email: string; purpose: string; binding: string; context?: ChallengeContext }): Promise<{ challengeId: string; expiresAt: string }>;
  /** A wrong code, an expired or used challenge and a binding mismatch return the same `{ ok: false }`. */
  complete(input: { challengeId: string; binding: string; code?: string; linkToken?: string }): Promise<{ ok: true; email: string } | { ok: false }>;
  /** Link confirm step: records that the link was confirmed, issues nothing (see `binding` below). */
  confirmLink(input: { challengeId: string; linkToken: string }): Promise<void>;
}
interface ChallengeContext { readonly clientLabel?: string; readonly ipHash?: string }   // shown in the mail, never trusted

interface GuestDirectory {
  get(holder: string): Promise<GuestRecord | null>;
  status(holder: string): Promise<'invited' | 'active' | 'blocked' | 'erased' | null>;
  touch(holder: string, at: string): Promise<void>;                  // best effort
  sessions: {
    isActive(sessionId: string): Promise<boolean>;
    list(holder: string): Promise<readonly GuestSession[]>;
    revoke(sessionId: string, by: 'holder' | 'owner' | 'admin' | 'system'): Promise<void>;
    revokeAll(holder: string, by: 'holder' | 'owner' | 'admin' | 'system'): Promise<void>;
  };
}
```

**Normative properties of a verifier** (the conformance suite asserts each, as it does for other ports):

| Property | Requirement |
| --- | --- |
| Credential at rest | a **keyed** digest (`runtime.signer`), never a bare hash; a dump must not reveal a six-digit code |
| Single use | `complete` consumes with one conditional write; a second use fails like a wrong code |
| Attempts | the counter increments **before** the comparison, atomically; the cap kills the challenge; default 5 |
| Expiry | default 10 minutes, host-settable between 1 and 60 |
| One live challenge | a new `begin` for (email, purpose) invalidates the previous one |
| Binding | `binding` is an opaque string the host derives from something only the initiating client holds (a cookie nonce). `complete` succeeds only with the same value. A link confirmed in another browser cannot yield a session there |
| Link safety | the link credential is verified only by `confirmLink`, which a host calls from a `POST` (never a `GET`), because mail scanners fetch links; the credential should travel in a URL fragment, not a path or query |
| Uniformity | every failure is `{ ok: false }` with the same latency class; whether an address may sign in is decided by the **host before** `begin` and must not change the response |
| Limits | issuance and attempt limits sit on the existing `RateLimiter` port, keyed by address, by IP digest and globally |

**The ports do not say where identity lives.** An implementation may keep its own guest and challenge tables, or may back
`GuestDirectory` with the host's existing user accounts and `GuestIdentityVerifier` with the host's own email proof (a
magic link or one-time code from its identity provider). The kit sees only "this address is verified", an opaque holder id
and a session id, so a guest who is also an account holder, or who later becomes one, keeps the same holder id. Erasure is
`GuestDirectory.erase`; what else it removes (an account, for example) is the host's decision.

The kit ships `memoryGuestIdentityVerifier` and `memoryGuestDirectory` (tests, local development, self-hosters) and a
Postgres implementation of both beside the existing store adapters, plus the conformance suite. `requestCode`/`checkCode`
(ADR 0004) are unchanged for the per-artifact page flow; the memory code store moves to a keyed digest under the same
suite (a bug fix, called out in the changelog).

**The directory is consulted on every guest call.** `GuestPrincipal` (ADR 0013) gains `sessionId?: string`. The guest
policy first asks `directory.status(holder)` (a blocked, erased or unknown holder is refused with the uniform answer
below) and, when `sessionId` is present, `sessions.isActive(sessionId)`. Both are expected to be one indexed read each
and are never cached by the kit. A host without a directory passes none; behaviour is then exactly ADR 0013's.

**Revocation levels**, all effective at the next call: a session (device), every session of a holder, a grant (ADR 0013), a
holder's status (`blocked`), and a global switch (`GuestPolicyGate`, below).

**Uniform refusals.** A guest whose token is invalid, whose holder is blocked or whose session is revoked gets the same
`401` or `403` with the same fixed body, whatever the cause. A request for an artifact that is unknown, deleted, not
granted, expired, agent-disabled or excluded gets `not_found` with byte-identical bodies (the existing rule, extended to
expiry and session narrowing).

### 3. Guest edits are suggestions (amends ADR 0013 (f), replaces its PR 8)

ADR 0013's `Proposal`, `ProposalStore`, `artifact_proposals`, `artifact_proposal_decide` and `artifact_proposal_status` are
**not built**. A guest edit by a grant with `editMode: 'suggest'` is an ADR 0016 `Suggestion`:

- `artifact_update` with `edits` from a suggesting principal creates a suggestion instead of a version. The thread is the
  caller's choice (`threadId`) or a new **page thread** the kit opens (`anchorId: null`, `kind: 'page'`), so a page-wide
  edit needs no comment first. The proposer's one-line reason is the comment body.
- A suggesting principal sending whole-document `html` is refused with `invalid` and a message that says "send `edits`"
  (ADR 0016's bounds: 1 to 10 edits, 8 KiB inserted). Whole-document proposals are the one 0013 capability dropped, for a
  single review path.
- A pending suggestion is a comment like any other and is visible to everyone who can read the thread. The suggestion's own
  status is returned to its author by a new `artifact_suggestion_status` tool, which replaces
  `artifact_proposal_status`.
- Validation at propose time, concurrency (`expectedVersion` at accept), the escaped diff preview, `stale`, expiry, events
  and the tainted-thread rule for auto-accept are ADR 0016 section 4 and 5, unchanged. **A guest comment taints the
  thread, so auto-accept never applies to a guest suggestion.**
- Accepting is an owner or editor action; a guest, including the author, never accepts. The new version's `createdBy` is
  the author and the event records `acceptedBy`, as 0013 (f) specified.
- `editMode: 'direct'` keeps 0013's direct path with `expectedVersion` and `conflict` without HTML.
  The guest database role of section 4 has **no function that creates a version**, so a direct guest edit cannot run under
  that role. A host that wants `direct` supplies its own narrowly scoped writer (a further `SECURITY DEFINER` function
  that checks the live grant, the session, the edit mode and `expectedVersion`) and takes the review that implies; the kit
  does not generate one in this ADR.

### 4. Postgres guest role and row-level security

The Postgres adapter gains a generator beside `postgresSchemaSql`:

```ts
postgresGuestRoleSql({ schema, role: 'artifactkit_guest', holderSetting: 'artifactkit.holder', emailSetting: 'artifactkit.holder_email', sessionSetting: 'artifactkit.session', credentialSetting: 'artifactkit.credential', keySetting: 'artifactkit.key' }): string
```

Idempotent. It produces, for the kit's own tables:

- a `NOLOGIN` group role that owns nothing; the host creates its login user as a member. `revoke all ... from public`;
  `usage` on the kit schema only; explicit grants only; default privileges never grant to it.
- `force row level security` policies for that role: `artifact_meta` readable when `id` is among the holder's live guest
  grants; page bodies readable only through a security-barrier view `guest_current_page` joined to the artifact's current
  version (a guest cannot select older versions); comment threads and comments **readable only through a security-barrier view**
  (`guest_visible_comments`) that applies the credential's role and the session's exclusions (every comment on a granted artifact is visible, section 1), and **writable only through functions** (below), never by direct
  `insert`; the role has no privilege on the comment tables themselves.
- `SECURITY DEFINER` functions with a pinned `search_path` that are the guest's whole write API:
  `guest_add_comment`, `guest_reply`, `guest_resolve_own_thread`, `guest_add_suggestion`. Each re-checks the grant live,
  forces the author to the holder, forces the agent origin for agent credentials, enforces the caps and the
  filter, writes the event, and returns the row. The role has `execute` on them and nothing else.
- the policies read **transaction-local** settings, set by the adapter at the start of each guest request:
  `select set_config('artifactkit.holder', $1, true), set_config('artifactkit.holder_email', $2, true), set_config('artifactkit.session', $3, true)`. The third is the session id from the verified credential. Two more settings carry the **credential's own scope**:
`artifactkit.credential` (`human` for a browser session, `oauth` for an agent token, `key` for an ADR 0013 agent key) and
`artifactkit.key` (the key id, empty otherwise). The functions and policies resolve the credential's live restrictions in
the database, not from the application's claim: for `key`, the key row must exist, be unexpired and unrevoked, belong to
the holder, and bind exactly the artifact being touched, with its `credentialCeiling` applied to the role; for `oauth` and
`human` the session's exclusions apply; and `credential = 'oauth' | 'key'` forces the agent origin on every write, which a
`human` credential sharing the same guest session cannot get. A key therefore cannot read artifact B even when the holder
holds grants to both A and B, and a forgotten application filter cannot change that. On the session setting: a connection may be narrowed to a subset of the holder's artifacts (the host records exclusions per session), so the policies and functions must apply the **session's** exclusions, not only the holder's grants, and must check that the session belongs to the holder and is not revoked. A session-level `SET`
  is unreliable behind a transaction-mode pooler; a transaction-local one is not.

The adapter takes `{ guest: { holder, email, credential, sessionId?, keyId? } }` and runs every statement of a guest request in one transaction that begins
with those settings. Without it the adapter behaves exactly as today.

**What this defends, stated plainly.** It defends against bugs in guest-path code: a forgotten filter, an id typed by an
attacker, a future query. It does **not** defend against arbitrary code execution inside the process holding the login,
which can set the settings itself. The control for that threat is the surrounding deployment (the guest process holds no
other credential and lives apart from any trusted code), and the docs say so. Hosts whose grants live outside the kit
schema project them into a table in a schema the role can read (a trigger on the host's settings table is the simplest
way); the kit documents the pattern and ships the SQL for the kit's own `grant` view.

A conformance test connects **as the role** and asserts that it can read only the holder's artifacts, only the current
version, cannot write a comment as another author, cannot read or write any other table, cannot create objects, and that
its privileges queried from the catalog equal an expected list, so a later broadening fails the build.

### 4a. Tool descriptions are static (amends ADR 0013 (c))

ADR 0013 (c) said a guest-facing tool description opens with whom the agent acts for. A guest chooses their own display name, so
interpolating it into a description hands them a prompt channel into the agent's instructions. Descriptions for guest credentials
are **static text, identical for every guest**; they state that everything read is untrusted. The acting-for name and the artifact
title travel in **results**, as fields marked `trust: 'untrusted'`, never in a description, a `message` or an error.

### 5. Gates and events

- `WriteGate.check` already receives `{ op, principal? }` (ADR 0011). It also receives `kind: 'guest' | 'staff'` so a host
  can pause guests separately. **Comments remain ungated by default** (`gateComments` is unchanged); a host that wants a
  guest switch uses the new `GuestPolicyGate`, a one-method port `check(): { open: true } | { open: false }` evaluated per
  guest call before the directory, whose closed answer is the uniform `403`. It is the kill switch.
- New events, ids and states only (ADR 0003): `guest.session.created`, `guest.session.revoked`, `guest.blocked`,
  `guest.erased`, `grant.expired`, `suggestion.created`. Existing `guest.identified` is unchanged.

### 6. What stays out

An authorization server (ADR 0008, 0013), the consent page, mail copy and sending, claim flows and CRM linking, the
choice of rate-limit store (a shared `RateLimiter` is still the host's), erasure policy and retention numbers (the kit
provides `GuestDirectory.erase`, the host decides when and what else to remove), and agent keys (ADR 0013 PR 4 is
unaffected).

## Threat model deltas

| Threat | Mitigation | Residual |
| --- | --- | --- |
| Code recovered from a database dump | keyed digest, enforced by the conformance suite | a leaked signer key plus a dump, for a code already expired |
| Mail scanner consumes a magic link | link verifies only on `POST`; credential in the URL fragment | a scanner that submits forms |
| Link verified in the wrong browser | `binding` must match the initiating client | social engineering of the confirm step |
| Guest A's comment steers guest B's agent | untrusted-field marking, static tool descriptions, forced agent origin, display-name-only bylines | **accepted** under one trust boundary per artifact; a guest agent can follow instructions planted in another guest's comment. Revisit with real usage |
| Access that never ends | `expiresAt` on grants, per-call check | a host that sets none |
| Guest edit reaches a version unreviewed | suggestions only by default; guest comments taint auto-accept | `editMode: 'direct'`, which is a deliberate owner choice |
| Missing filter in guest code reads another artifact | row-level policies as the holder | code execution in the guest process |
| Blocked or erased person still holds a token | directory status read per call | the one call in flight |

## Consequences

- A host gets one login for many artifacts, one place to block or erase a person, per-device sign-out and an expiry on
  every grant, without inventing them.
- The kit has two small new ports and a larger adapter. Hosts that do not use guests are unaffected; the generator and the
  ports are inert until passed.
- One review path for guest edits. ADR 0013's proposal tools never ship, which narrows 0013 (whole-document guest
  proposals are gone). The comment-thread machinery (ADR 0016) now carries more weight, so its tests gate this work.
- RLS plus functions adds database objects hosts must migrate. The generator is idempotent and its rollback is dropping
  owned objects and the role.
- **Unknowns.** (1) Whether every Postgres pooler honours transaction-local settings in the transaction mode the host
  uses; the adapter's test rehearses it and the doc lists the fallback (a host-side bridge instead of a database role).
  (2) Per-call directory reads add two indexed queries; measured, not cached. (3) ADR 0016 handoffs addressed to a guest's agent
  stay explicit `principal` targets; one trust boundary does not change who may be addressed.

## Alternatives considered

- **Keep `Proposal` beside `Suggestion`.** Double the chrome and the paths to a version. Rejected for one queue.
- **Put session and block state in the token.** Cheap, wrong on revoke, and ADR 0013 already refused authority in tokens.
  The token may carry a session id (identity, not authority) so a device revoke is effective at once.
- **Reuse `checkCode` for identity.** It is artifact-scoped by design; making it identity-scoped would change a shipped
  contract.
- **Per-guest database roles.** Strongest isolation, unmanageable and meaningless behind a pooler.
- **Row-level security alone, without functions.** Reads are fine; a direct `insert` policy would have to re-implement the
  caps, visibility and forced origin in SQL expressions. Functions keep those rules in one reviewed place.
- **Grant expiry enforced by a sweeper.** A missed sweep is a live expired grant. Per-call evaluation is the only safe
  default; a sweeper may only tidy.

## Implementation notes

Ordered, each independently releasable and inert until used. Sizes as in ADR 0013.

1. **Grant and settings fields**: `expiresAt`, `editMode` in
   `normaliseAccess`/`readAccess`, `levelFor` expiry, `grant.expired`; memory adapter and conformance. M.
2. **Verifier and directory ports**: types, memory implementations, the conformance suite, keyed-digest fix for the memory
   code store, `GuestPrincipal.sessionId`, directory consulted in the guest policy, uniform refusals, `GuestPolicyGate`,
   new events. M/L.
3. **Postgres implementations** of the verifier and directory (schema in `postgresSchemaSql` behind an option) and
   **`postgresGuestRoleSql`**, the `guest` adapter option, the functions and views, and the role conformance test. L.
4. **Guest suggestions**: `artifact_update` routing for suggesting principals, page threads,
   `artifact_suggestion_status`, removal of the 0013 PR 8 proposal surface from the plan, ADR 0013 and the docs updated.
   Depends on ADR 0016's suggestions. L.
5. **Docs**: a host guide (identity, sessions, revocation levels, role and RLS limits, pooler note) and the conformance
   suite's README. S.

## As implemented: grant expiry (step 1, `expiresAt` only)

`expiresAt` is an optional field on a named-email grant in `AccessSettings`. It is validated on write as a full ISO 8601
date-time with an explicit timezone and stored normalised to UTC; anything else is `invalid`. Absent means no expiry.
It is evaluated per call against the runtime clock by `levelFor`/`accessFor` (a `now` input), by the emailed-code and
invite paths, by the access-request check, and by the `GrantStore` projection, so an expired grant looks like no grant to
everyone but the owner (who still reads it in the settings document). With no `now` supplied, a grant that has an
`expiresAt` fails closed as expired. `editMode` and the `grant.expired` event are not part of this change.

## Open questions

1. Should `GuestDirectory` be optional forever, or required once a host enables guest agents? **Recommend optional**, with
   the guest policy refusing to serve OAuth guests when absent unless the host passes `acceptUnknownHolders: true`.
2. Is `purpose` on the verifier a free string or an enum? **Recommend a free string** the host names, validated only for
   length and charset.
