---
"@artifactkitdev/core": patch
---

The CLI now labels the link `publish` and `update` print. `GET /v/<id>` opens only with a view token the host mints (`mintViewToken`) and answers `403` without one, so printing it bare handed a stranger a dead page as the result of their first publish. The output now says `(staff view; needs a view token, 403 without one)` and names the command that mints a link a reader can open — `artifactkit share <id>` — or prints the existing share link when the artifact already has one. The API response shape is unchanged: `--json` still returns the same `url` and `shareUrl`.
