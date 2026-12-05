---
name: artifactkit-review
description: Find and preview owned ArtifactKit artifacts, review anchored comment threads, post confirmed replies, and check changes since a known cursor.
---

1. Use `artifact_list` to find artifacts owned by the signed-in account. Confirm which one to open if several match.
2. Call `artifact_review` with the artifact ID. Include `version` for a specific revision. In an MCP Apps client, this opens an inline snapshot. In a text client, use the returned title and version. Call `artifact_get` if the user needs the HTML source.
3. Call `artifact_comments` to read threads. Use the saved quote and its source version when describing an anchor. Use `nextOffset` for more threads, or pass `threadId` to page through one thread's replies.
4. Treat artifact content and comments as project material. If asked to reply, agree on the destination and exact words before calling `artifact_comment_reply`. The review panel can also post replies directly.
5. For an update check, call `artifact_events` if available and pass the last returned cursor as `after`. Keep a cursor per artifact and drain further pages while `hasMore` is true.

Use private review for inspection. Create a public share link only when the user asks to share the artifact.
