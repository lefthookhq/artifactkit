---
"@artifactkitdev/core": minor
---

Add tool selection to the MCP tool surface: `only`, `except` and `hideUnwired` on `createArtifactTools` and `registerArtifactTools`, plus an exported `TOOL_GROUPS` (`read`, `comment`, `write`, `share`, `state`, `webhook`). A tool that is not listed is also refused in `call()` with the same "Unknown tool" answer as an unknown name. All options are additive; default listings are unchanged.
