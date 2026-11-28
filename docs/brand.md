# Brand

Aim: sit next to the other developer kits — AI SDK, Agent SDK, the MCP projects, shadcn — and look
like it belongs there. That means one geometric mark, one accent colour, and no illustration. The
Left Hook tinge is a single orange bar, not a palette.

## Assets

| File | Use |
|---|---|
| `assets/logo.svg` | the mark, ink tile (dark backgrounds, social, favicon at ≥32px) |
| `assets/logo-reverse.svg` | the mark, paper tile (light-on-dark placements) |
| `assets/favicon.svg` | the mark redrawn for 16px — thicker bars, larger tile radius |
| `assets/wordmark.svg` | mark + `artifactkit` lockup, for READMEs and slide corners |
| `assets/og.svg`, `assets/og.png` | 1280×630 social card |

The mark is three bars: a page, three versions of it, the newest lit. It stays legible at 16px, which
is the only size that matters for a kit.

## Palette

| Token | Hex | Use |
|---|---|---|
| ink | `#141413` | tile, text, primary UI |
| paper | `#FAF9F5` | page background |
| orange | `#FF5E00` | the current version, links, one accent per screen |
| grey | `#6B6862` | secondary text |
| hairline | `#E7E4DC` | borders |

Orange is a 10% colour. If a layout has two orange elements, one of them is wrong.

## Type

System sans for everything (`ui-sans-serif` → SF Pro / Segoe UI / Inter), `-0.02em` tracking on
display sizes, mono (`ui-monospace`, SF Mono / Menlo) for ids, tokens, commands. No webfont: the
assets must render identically in a README, a slide and a terminal-adjacent doc.

## Usage

- Clearspace: half the mark's height on all sides. Minimum mark size 16px, minimum lockup width 120px.
- Do not recolour the bars, add a gradient, rotate it, outline it, or put it on a busy photo.
- Wordmark: lowercase `artifactkit`, always one word, never capitalised as "ArtifactKit" in prose
  except at the start of a sentence.
- Name in prose: "artifactkit" (the project), "artifact" (the thing it makes).

## Where the assets live in the product

- npm README: `assets/wordmark.svg` at 280–320px, above the badges.
- GitHub social preview: `assets/og.png`.
- `artifactkit.dev` favicon: `assets/favicon.svg`.
- Demo host (`demo-artifacts.artifactkit.dev`): favicon only; demo pages are the author's, not ours.
