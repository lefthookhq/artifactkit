---
"@artifactkitdev/core": minor
---

Add opt-in margin widgets for anchored comments. `mountCommentViewer({ widgets: true })` draws a compact marker beside each block that has a thread, expanding to the full thread with a reply box, plus a page card and a "Not on this version" card, and adds `show()`, `hide()`, `toggle()`, `isShown()`, `isOpen()` and an `onChange({ shown, openCount })` callback. The in-frame picker gains `track` and `highlight` commands and an `anchor-rects` message so hosts can place their own markers. Nothing changes unless `widgets` is set.
