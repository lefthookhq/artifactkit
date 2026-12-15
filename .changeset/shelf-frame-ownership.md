---
"@artifactkitdev/core": patch
---

Fix the version history shelf re-enabling an artifact frame that another component had made inert. Closing the shelf now hands back `inert` and `aria-hidden` once, at close time, and only where its own value is still in place; the delayed cleanup only clears the shelf's close-animation transition. Malformed host author or summary values no longer break the shelf, and standalone viewer controls apply `styleNonce` to a `styleHref` stylesheet.
