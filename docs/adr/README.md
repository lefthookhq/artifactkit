# Architecture decision records

One file per decision, numbered in the order they were written. The status is copied from each file's own
`Status` line; the file is authoritative.

| ADR | Title | Status |
|---|---|---|
| [0001](0001-hexagonal-core.md) | Hexagonal core with DDD aggregates | accepted |
| [0002](0002-store-capabilities.md) | Store capabilities are declared, not assumed | accepted |
| [0003](0003-events-and-artifact-state.md) | Artifact state, activity, and event-driven subscribers | accepted and implemented |
| [0004](0004-email-gate.md) | An optional email-capture gate in front of share links | accepted and implemented |
| [0005](0005-identity-and-console.md) | Identity, the signed-in console, and per-artifact metrics | proposed (draft) |
| [0006](0006-access-roles-and-levels.md) | Mapping collaboration access roles onto capability levels | accepted and implemented on the runtime branch |
| [0007](0007-capability-runtime.md) | A capability runtime, so an artifact page written for Claude runs here | accepted; steps 1-3 and part of 5 implemented |
| [0008](0008-artifactkit-is-an-app.md) | Artifactkit is an app you install, and an API you mount | proposed |
| [0009](0009-invites-and-engagement.md) | Invites and engagement evidence | proposed |
| [0010](0010-agent-authored-comments.md) | Agent-authored comments, with declared origin | accepted and implemented |
| [0011](0011-host-policy-ports-for-tools.md) | Host policy ports, so a host can run the kit's tools unchanged | proposed (amended) |
| [0012](0012-upload-tickets-as-a-pluggable-route.md) | Upload tickets and redemption as a pluggable route | proposed |
| [0013](0013-guest-collaboration-and-guest-agents.md) | Guest collaboration and guest agents | proposed (amended) |
| [0014](0014-margin-widgets-for-anchored-comments.md) | Margin widgets for anchored comments | proposed |
| [0015](0015-versions-as-deltas.md) | Versions as deltas | proposed |
| [0016](0016-send-to-agent.md) | Send to agent: handing a comment thread to a listening agent | proposed; section 4 (suggestions) and its part of section 7 implemented, opt-in |
| [0017](0017-guest-identity-sessions-and-database-isolation.md) | Guest identity, sessions, edits as suggestions, and database isolation for the guest path | proposed; section 3 (guest edits are suggestions) and `editMode` implemented, opt-in |
