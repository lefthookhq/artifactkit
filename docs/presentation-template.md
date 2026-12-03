# Presentation starter extracted from the InSite reference

This is a source-checkout example, not a new npm subpath or a complete hosted presentation service. It extracts the useful structure of Sean's InSite presentation into an ordinary, self-contained HTML artifact. It adds no framework, slide-engine, analytics or realtime dependency.

## Build and preview

```sh
npm run example:presentation
python3 -m http.server 8794 --bind 127.0.0.1 --directory .presentation-output/public
```

Open http://127.0.0.1:8794. Publish **only** `.presentation-output/public/index.html` through the existing artifact publish API/MCP tool if publication is desired. Building this example does not publish anything. Never serve the whole output directory: its separate `private/presenter-notes.json` is presenter-only data. The sample notes are illustrative, but real notes still need authorized host storage and delivery.

The public page has a labelled outline, per-slide reveals, Back/Reveal/Next, keyboard navigation, a narrow-screen slide selector, optional fullscreen and a reading/print fallback. There is no blanket click-to-advance handler. Keyboard shortcuts leave controls and editable content alone. JavaScript-disabled readers see every slide; printing includes all reveal steps. Transitions are immediate, so reduced-motion readers get the same complete content.

## What the source actually contains

The supplied reference is the local, uncommitted `app/insite/` route in `insite-presentation/zapier-prep`, based on `seanspeaks/v0-zapier-presentation-prep`. Its parent checkout's last commit does not identify these untracked route files. They were inspected directly; the old Zapier root route was not treated as the reference.

| Source | Useful pattern | Extraction decision |
| --- | --- | --- |
| `app/insite/page.tsx` | JSX slide bodies keyed by stable IDs; section outline; forward/reverse reveal state | Keep stable IDs and explicit reveal steps; render neutral starter content |
| `app/insite/notes-data.ts` | Ordered metadata, section, label, title, minutes, `[n]` speaker cues and “if asked” notes | Keep duration targets and typed cues; separate public slide data from presenter material |
| `app/insite/presenter/page.tsx` | Current/next context, elapsed time, pacing and navigation | Reference for a future authorized presenter console; do not imply it is implemented here |
| `app/insite/insite.css` | Large readable slides, labelled rail, mobile layout, print handling | Use the existing ArtifactKit paper/ink/control system; copy no custom fonts or logos |

The InSite route imports React, its own stylesheet and notes data. It does **not** import `professional-presentation.tsx`, `interactive-assistant.tsx` or `mcp-info-section.tsx`; those older shared components are not prerequisites. GSAP, the password layer, assistant/model calls, analytics and all vendor/customer content stay out of this extraction. No Slack export, API credentials or original speaker-note content is copied.

The original public route imports all notes into its client bundle; `?present` hides controls rather than providing a privacy boundary. Its presenter uses one hard-coded `insite-deck` BroadcastChannel, has no session isolation/heartbeat, and treats the first received state as synchronized. Its elapsed timer starts on advancement and has reset but no explicit pause/resume. These are reference limitations, not behavior to carry into a hosted product.

The presentation's visual bodies are in `page.tsx`; metadata and notes alone cannot reproduce the slides. This starter therefore uses a small explicit content shape rather than claiming to convert arbitrary JSX automatically. Its titles and copy are illustrative. It copies no historical dates or performance claims, so the older Zapier timeline cannot become a new source of truth. A later migration of the real Canva deck must use Sean's corrected timeline note, including the Aug 2024 endpoint, and exclude unsupported claims.

## Authoring boundary

Edit `examples/presentation/deck.ts`. Each public slide has a stable slug, section, title, summary, point sequence and duration target. Presenter notes are a separate object keyed by that same ID. `parseCue` migrates the reference's `[n]` convention into a typed `{ step, text }` cue; validation rejects duplicate IDs, missing slide references and out-of-range cues.

`renderAudience` explicitly projects public fields and escapes authored text. It never serializes the authoring object or accepts raw HTML. Rich diagrams or interactive slide bodies can be introduced deliberately in a later renderer; the reference's one-off SVGs are content, not a required framework. `renderPresenterData` produces a separate sidecar with notes and timings. Keep these contracts in examples until a real host integration establishes what should become a supported package API.

## Presenter, questions and session architecture

The next implementation composes an authenticated presenter host with the public audience artifact. It needs explicit start/pause/resume/reset, current/next context, per-slide and total pacing, recovery and a usable inline fallback. Rehearsal/session state must not create artifact content versions on every tick.

Do not copy the global BroadcastChannel. For same-browser sessions, use a deck/version/session-scoped host transport, validate commands, establish the current controller and show connection loss. Browser same-origin broadcasting is not remote audience synchronization or an authorization system. A sandboxed opaque artifact should use a mounted-frame bridge to its trusted host; it should not open host storage or call authenticated APIs. Any future remote synchronization belongs behind an optional host adapter.

Questions should reuse the comment client/thread model, recording the displayed version plus a stable slide ID in a presentation-aware anchor adapter. The generic element picker's text hashes are not a substitute for that slide contract. The stock `presentation` comment preset can provide document questions today; this starter does not wire slide-specific questions, votes, moderation, live delivery or presenter notes into public HTML.

Acceptance for the presenter integration must cover private-note exclusion from all audience responses/exports, independent simultaneous decks, pause/resume/reset, reconnect and stale controllers, keyboard focus, questions across slide edits/reordering, and browser sandbox operation. Use the existing comment and versioning use cases rather than a second conversation store.

## Reference provenance

The local route was untracked when audited on 2026-12-02. SHA-256 identifies the two primary inputs without copying their private content:

- `app/insite/page.tsx`: `a75dee8375e6760b5bd86389faa8fd982c95b486ee6a03577f8820326596ce6b`
- `app/insite/notes-data.ts`: `4dcdb3bcf85bb5f0b569364830e54f42a341163be22802bbf0605a42b8dce779`

The source checkout and its uncommitted files were left unchanged.

## Browser review of the starter

On 2026-12-02, a hands-on in-app browser pass exercised all three slides, reveal/advance/back, keyboard advancement, outline links, reading/presentation switching, the mobile selector, completion and the fullscreen fallback. Desktop, intermediate and phone layouts were checked, including 1440×900, 820×900, 390×844, 390×568 and a 320px-wide overflow check. Short screens scroll normally; advancing from a scrolled footer now brings the next heading into view. Reading-mode outline selection is retained on return to presentation mode. The final control explicitly says “End of deck.”

The footer sits at the viewport bottom when content fits and remains in normal flow for longer content. Styling retains the existing paper/ink typography and controls. No console errors appeared in the final clean preview. The in-app browser rejected fullscreen; its inline fallback worked. Successful native fullscreen entry, actual print output and other browser engines were not established by this pass.
