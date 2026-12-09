---
"@artifactkitdev/core": patch
---

docs: the npm README catches up with the repository

The README published with 0.6.0 still said "65 tests" and omitted `nvm use`, the
conformance command and the two minimal mounts. Three documentation merges landed
after the release (#57, #58, #59); npm only carries a new README when a version is
published, so this patch exists to carry it.
