---
"@artifactkitdev/core": minor
---

Inline comment composer: picking an element opens a thin, translucent box next to it, almost all
textarea, instead of putting the composer in the corner panel. The picker now reports the element's
viewport rectangle (optional field, older hosts unaffected), and `commentInline(anchor, rect)` lets a
host that draws its own picker open the same composer.
