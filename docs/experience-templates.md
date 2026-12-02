# Experience templates

An artifact is a shareable experience, not only a generated document. A useful starter library can offer four entry points while keeping the same HTML contract, versions, permissions and conversation underneath.

| Starter | Typical content | Default chrome | Useful host extensions |
| --- | --- | --- | --- |
| Sales room | Buyer-specific overview, proposal, resources, next steps | Questions, element comments enabled | Participant access, activity events, custom domain, CRM adapter |
| Presentation | Ordered slides, speaker context, supporting links | Questions, element selection off initially | Slide navigation, presentation mode, audience view |
| Review document | Memo, report, specification or proposal | Discussion, element comments enabled | Review status, exports, approval workflow |
| Mockup | Interactive prototype or alternate design directions | Feedback, element comments enabled | Viewport controls, variant navigation, design-tool links |

The current `COMMENT_EXPERIENCES` presets implement only the discussion defaults above. The complete starter layouts and listed extensions are concepts to implement separately. A sales room should not require CRM credentials; a presentation should remain readable without an audience service.

## Composition

A starter has two pieces: authored HTML and trusted viewer configuration. Agents generate or update the HTML; the host supplies the selected chrome preset, displayed version, permissions and authorized comment client. Domain rules and persistence remain shared. See [the commenting integration guide](comments.md).

Start with examples in this repository, retaining the single-package boundary. Once real usage establishes repeatable layouts, a template catalog can store starter HTML plus validated metadata such as name, description and preferred experience. Choosing a template must never grant permissions or install executable host code.

Host extensions use application use cases and ports. Tracking listens to artifact events through an adapter. Custom domains and embedded viewers belong to hosting and access policy. Keep customer identity, analytics, CRM and realtime credentials outside artifact HTML. None of these starters depends on one agent vendor.

The first implementation priority is the review document and mockup: both exercise element selection and a shared feedback loop. A sales room adds access and distribution requirements; a presentation adds navigation and display requirements. Build those capabilities explicitly rather than suggesting that changing a discussion title completes either product.

## Presentation reference and extraction plan

Sean has an existing Claude-created presentation to use as the implementation reference. Its file/repository/link has not yet been identified. Inspect it before choosing a slide engine, data schema or template implementation; preserve useful behavior and prefer its existing tooling where suitable. The following are requirements to evaluate, not shipped features.

- **Audience view:** readable slides, deliberate navigation, optional fullscreen, share/embed behavior and an accessible reading fallback.
- **Presenter view:** current/next slide, speaker notes and controls. Notes marked private must be fetched through presenter authorization and excluded from audience HTML, data, exports and public shares; hiding them with CSS does not provide privacy.
- **Timing:** optional per-slide targets, total elapsed time, rehearsal and explicit start/pause/resume/reset. Keep a local rehearsal timer separate from durable content versions. Automatic advancement should be an explicit mode.
- **Questions:** associate audience questions with stable slide IDs and the displayed artifact version. Reuse shared comment threads, permissions and resolution; let the presenter choose when to reveal or address them.
- **Transitions:** explicit transition/reveal state, keyboard and touch navigation, predictable back behavior, and reduced-motion support. Audience controls and question entry must not accidentally advance slides.

Extract a small working example from the reference before building a catalog. Identify stable slide IDs, layouts, notes, duration hints and transition configuration independently of the deck's subject matter. Assess whether its engine can remain an optional presentation adapter rather than a dependency of the domain or comment modules. Keep presenter-session synchronization and persistence behind explicit host boundaries; do not introduce a realtime service merely to run a local deck.

Acceptance should exercise presenter/audience separation, pause/resume, slide-linked questions across a content update, reduced motion, keyboard navigation, reload/recovery and an ordinary share reader. Fullscreen or a second presenter window may be unavailable in embedded contexts; the host needs a usable inline fallback.
