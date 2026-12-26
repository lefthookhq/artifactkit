---
'@artifactkitdev/core': patch
---

`npm run demo` now serves a root page at `http://localhost:8788`. The README and the public quickstart both tell a stranger to open that URL, and the demo answered `GET /` with an empty `404 Not Found`, so the first click of the first run looked broken. The demo opts into the lost-and-found page the kit already ships (`home: {}`), branded `ArtifactKit demo`, with its Documentation link pointing at the host's own `/docs` reference. No API change: omitting `home` still leaves `GET /` as it was.
