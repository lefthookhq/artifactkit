---
name: artifactkit browser comments
description: Optional paper-and-ink comment chrome around independently authored artifacts.
colors:
  ink: "#141413"
  paper: "#faf9f5"
  muted: "#625f58"
  line: "#dedbd2"
  accent: "#a53c00"
  error: "#9a2525"
  selection: "#ffd3b8"
typography:
  title:
    fontFamily: "system-ui, sans-serif"
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.3
  body:
    fontFamily: "system-ui, sans-serif"
    fontSize: "14px"
    lineHeight: 1.5
  author:
    fontFamily: "system-ui, sans-serif"
    fontSize: "13px"
  meta:
    fontFamily: "system-ui, sans-serif"
    fontSize: "12px"
rounded:
  control: "8px"
  field: "6px"
spacing:
  small: "8px"
  medium: "12px"
  header-block: "16px"
  gutter: "20px"
components:
  button:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "8px 12px"
  button-submit:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    rounded: "{rounded.control}"
    padding: "8px 12px"
  button-submit-hover:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.paper}"
  input:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.field}"
    padding: "10px"
  panel:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    width: "min(var(--ak-comment-width), 100%)"
---

# Design System: artifactkit browser comments

## Overview

**Creative North Star: "Read the artifact first"**

This records the optional browser comment chrome implemented in `src/browser/comment-styles.ts` and `src/browser/comment-viewer.ts`. The established identity remains in `docs/brand.md`: paper, ink, restrained orange, system sans and no decorative illustration. These tokens apply to the surrounding comment UI; each author's artifact retains its own appearance.

Discussion stays out of the reading area until requested. Compact native controls, clear text and thin dividers carry the interface. This is a reusable browser extension, not a replacement identity for artifactkit or a theme for authored documents.

**Key Characteristics:**
- Paper and ink with a restrained, darker orange for interactive emphasis.
- System sans typography and explicit keyboard focus.
- A floating trigger and an overlay drawer with a full-width mobile mode.
- Isolated shadow DOM chrome with host customization hooks.

## Colors

### Primary

The `accent` token is the comment chrome's darker orange, used for focus, selection mode, caret and submit hover. The brand's bright orange remains defined in `docs/brand.md`; this scoped functional color does not replace it.

### Neutral

`paper` and `ink` ground the panel, buttons and input. `muted` serves metadata and hints; `line` separates regions and outlines controls. Muted and line defaults are specific to this comment implementation, rather than revisions of the brand palette.

`error` identifies load or write failure; `selection` supplies the text-selection background with ink text.

**The Restrained Accent Rule.** Keep orange functional and sparse; do not turn the comment panel into an orange surface.

## Typography

Use the implemented system sans stack without a downloaded font. The body role governs labels, controls and comment text. Title is a compact semibold heading; author names are a smaller strong element, and metadata and the numeric badge use the meta size. The badge uses tabular numerals. Preserve user line breaks in comment bodies and wrap long names, targets and text.

## Layout

The closed interface is a top-right trigger with a minimum target of 44 by 44 pixels, positioned 20 pixels from the top and right. The open panel is fixed to the right edge from top to bottom, with a default width of 360 pixels capped at the available width. It overlays the artifact rather than reflowing it. The trigger is hidden while the panel is open.

At a maximum viewport width of 600 pixels, the panel occupies the full width, includes the bottom safe-area inset, and the closed trigger moves to 12-pixel offsets. This mode is a modal dialog: focus remains in the panel and the artifact iframe becomes inert. Desktop uses a complementary region. Closing returns focus to the trigger.

The panel is a vertical flex layout: header, wrapping tools, filter, scrolling thread stream and composer. Its 20-pixel inline gutters align the regions. Thread content is divided by rules rather than separate cards. The textarea starts at 92 pixels high, resizes vertically and is capped at 25svh. Controls have at least 44-pixel height.

## Elevation & Depth

The current chrome has no shadows and no animated transitions. A paper background, thin borders and fixed stacking establish separation: trigger at z-index 1000, panel at 1001. Hover uses a six-percent ink blend over paper; submit hover uses the accent. Focus uses a two-pixel accent outline with a three-pixel offset. Do not invent motion or shadow tokens from these static states.

## Shapes

Buttons have gently rounded control corners; textarea and filter use the smaller field radius. The panel is rectangular and outlined. Icons are inline, unfilled, round-ended SVG strokes at 20 pixels with a 1.6-pixel stroke. Dividers and outlines are one pixel.

## Components

### Trigger and buttons

The speech-bubble trigger includes an open-thread count. Selection mode changes its accessible label to cancel selection and applies accent ink. Buttons use paper, an outline and the control radius; submit uses ink with paper text. Disabled controls use 0.55 opacity and a default cursor. Preserve accessible names on icon-only controls.

### Panel and thread stream

The panel offers page comments, explicit element selection, status filtering and refresh. Selection temporarily closes the panel so the artifact is reachable; Escape cancels. Thread metadata communicates open/resolved state and original version. Anchored quotes can focus the element; orphaned anchors retain their original comment with a visible explanation, and rebound anchors identify the updated match. Threads remain flat, separated by rules.

### Composer and feedback

The labelled textarea preserves separate drafts per target or reply. Busy state disables writing controls and changes the posting label. Errors remain visible in an alert and failed writes preserve the draft. Read-only access replaces the form and creation tools with an explanatory hint. Empty and loading states use muted text. These states need plain language rather than decorative illustrations.

### Customization boundary

The shadow host exposes `--ak-comment-ink`, `--ak-comment-paper`, `--ak-comment-muted`, `--ak-comment-line`, `--ak-comment-accent` and `--ak-comment-width`. Defaults are declared on `:host`; override them on the mounted host element. Style these exposed shadow parts: `trigger`, `panel`, `stream`, `thread`, `composer`, `input`, `submit`. There are no public header, filter or tools parts.

Hosts can choose `styles: false` and supply their own shadow stylesheet; `styleNonce` supports the bundled stylesheet under a nonce-based policy. Preset titles and selection availability adapt the same chrome, without assigning an appearance to the artifact. Host identity, permissions and persistence remain independent of the visual system.

## Do's and Don'ts

### Do:
- **Do** retain paper, ink and sparse orange in the default comment chrome.
- **Do** keep 44-pixel control targets and visible focus outlines when customizing.
- **Do** use the documented host tokens and shadow parts for customization.
- **Do** preserve the author's artifact appearance independently of comment chrome.

### Don't:
- **Don't** apply these scoped chrome tokens as a global artifact theme.
- **Don't** replace the brand palette or logo rules in `docs/brand.md` with this component's adjusted colors.
- **Don't** reserve a permanent discussion column in the default reading view.
- **Don't** hide orphaned comments or failed-write feedback behind decorative states.
