---
'@artifactkitdev/core': patch
---

`npm run demo` now prints a working review link: the demo mints a staff view token and prints `/v/<id>?t=<token>`. Before this, the printed `artifact` URL had no token, so a reader who pasted it got `403 This view link is not valid or has expired; reload the artifact page` — the demo's own headline link was dead on arrival, while the share link worked.
