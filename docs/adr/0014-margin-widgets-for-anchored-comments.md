# ADR 0014 — Margin widgets for anchored comments

**Status:** proposed · **Date:** 2026-12-15

## Context

The stock comment viewer (`mountCommentViewer`) is one floating "Discussion" panel. A reader who wants to know what
was said about a paragraph opens the panel, finds the thread in a list and presses its quote to scroll the frame to
the block. That works, but it is the opposite of how people review documents: comments sit in the margin, next to the
text they are about, and can be shown or hidden as a set.

Three limits of the current protocol stop a host from building that itself.

- The in-frame picker reports anchors as `{ id, kind, text }`. It reports a rectangle only for a `selected` pick,
  once, at the moment of picking. A host cannot place anything per block.
- Nothing tells the host when a block moves. The frame scrolls, resizes and mutates inside a sandbox with an opaque
  origin; the host sees none of it.
- The viewer has no notion of "shown". It has `open()` and `close()` for the panel, so a host that wants its own
  header button has to watch the DOM for the panel to change.

## Decision

Add, strictly opt-in and additive, a way for the host to ask the frame for the geometry of the blocks that have
threads, and a viewer mode that uses it. A mount that does not pass `widgets` sends and draws exactly what it did.

### Protocol

Two host-to-frame commands and one frame-to-host message, on the existing channels and session.

| Direction | Message | Meaning |
| --- | --- | --- |
| host to frame | `track { ids }` | Measure these anchors. At most `MAX_ANCHORS` ids, each a valid anchor id. An empty list stops tracking. |
| frame to host | `anchor-rects { rects }` | `{ anchorId: { x, y, width, height } }` in frame viewport coordinates, for tracked ids that are currently laid out. |
| host to frame | `highlight { id \| null }` | Outline one block without scrolling it. `null` clears. |

Properties the design relies on:

- **Nothing is measured until asked.** The picker's new code paths all start from a `track` command. A host that never
  sends one gets no new traffic.
- **The frame sends numbers and ids it was told about, nothing else.** No text, no attributes, no DOM structure. The
  host also drops any id it did not request, so a frame cannot widen the set by itself.
- **Same trust checks.** The picker only obeys messages whose `source` is its parent and whose session matches. The
  host only accepts messages from the mounted frame's window and the current session. A new `connect` makes the picker
  forget what was tracked, and the host re-sends `track` after every connect, so a navigated or reloaded frame is
  re-armed without the viewer doing anything.
- **Bounded.** Both directions are capped at `MAX_ANCHORS` entries. Ids are at most 200 characters and must look like
  picker ids (`kind:hash:n`), which also excludes `__proto__`. Rect values must be finite, magnitude under 100000, and
  width and height non-negative. The picker rounds and clamps what it measures to that range before sending; the host
  validates again because the frame is untrusted HTML.
- **Cheap.** The picker re-measures on scroll (including nested scroll containers), resize and DOM mutation, throttled
  to one measurement per animation frame, and sends only when the result differs from the last one it sent.

### Viewer

`mountCommentViewer({ widgets: true | { side, shown } })` renders, in the host's shadow root:

- one compact **marker** per block that has threads, a `<button>` placed beside the block on the margin side and
  stacked downward where markers would overlap, with the thread count as its label;
- a **card** that opens beside the marker on click, hover or keyboard focus with the full thread, a reply box, resolve
  and the agent badge from ADR 0010, and a link to the Discussion panel;
- a **page card** for document-level threads and a **"Not on this version"** card for threads whose block no longer
  exists, both pinned at the top of the margin because neither has a block to sit beside.

The panel stays. Widgets add a view; they do not replace one. Under 700px wide the markers step aside and the panel is
the only surface, as a modal bottom sheet.

The viewer gains `show()`, `hide()`, `toggle()`, `isShown()`, `isOpen()` and an `onChange({ shown, openCount })`
callback so a host can drive its own header button and badge from the viewer's state instead of observing its DOM.
`hide()` removes every widget, tells the frame to stop measuring and clears the highlight. Without `widgets`,
`show`/`hide`/`toggle` open and close the panel, so a host's button works in either mode.

## Alternatives considered

- **Let the frame draw the markers.** Rejected. The frame is untrusted HTML; its styling, scripts and focus order would
  decide how comments look and behave, and a marker is an input surface that must be the host's. The existing rule that
  chrome lives outside the frame stays.
- **Send every anchor's rectangle all the time.** Rejected. Up to 1500 rectangles on every scroll tick is wasteful when
  a document has a handful of threads, and it hands the host more than it needs. The host names the ids it wants.
- **Poll from the host.** Impossible across an opaque origin, and the frame already has the observers.
- **One marker per thread.** Two threads on one block would stack into a column of markers on the same line of text.
  One marker per block with a count, and a card that lists its threads, reads better and halves the collision work.
  Stacking still handles different blocks that sit close together.

## Consequences

- The picker script grows by a bounded amount of logic that is dormant unless tracked. The anchor-parity tests still
  hold because anchor ids are untouched.
- Positions are only as good as the frame's layout. A page that transforms or scales its content reports the rectangle
  the browser computes, which is what the user sees, so markers follow it. A framed page that is itself scaled by the
  host with a CSS transform is not corrected for; hosts that do this should leave `widgets` off or size the frame
  instead.
- Anchored threads are not placed until the picker has reported anchors at least once, since without it they can
  neither be placed nor judged gone. They remain in the panel meanwhile.
- A host built directly on `createCommentHost` gets `track`, `highlight` and `onRects` and can draw its own markers.
