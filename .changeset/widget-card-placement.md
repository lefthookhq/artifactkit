---
"@artifactkitdev/core": patch
---

Fix margin widget cards. A card now opens in the margin on the side away from its block (right of a right-hand marker, left of a left-hand one) instead of over the block's own text, flipping or moving below or above the block only when the margin has no room, and it always stays inside the viewer. The card is sized to its content up to the viewer height and scrolls its threads inside, so the reply box and the "Open in discussion" button are no longer cut off. Adds a `widget-body` part.
