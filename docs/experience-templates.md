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
