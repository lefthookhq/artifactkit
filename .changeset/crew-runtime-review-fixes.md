---
"@artifactkitdev/core": patch
---

Review fixes for the capability runtime. `db.acquire()` now stores the new lease, so a renewal extends the expiry and a
rival is refused until it ends (previously the old lease was restored and several holders could win in a row). A `db`
query on a native `DocStore` that has to hide unreadable documents asks the store for a wider window until the page is
full, so a limit no longer loses readable rows behind unreadable ones; a `DocStore.query` may therefore be called again
with a larger `limit` and the same cursor, and must keep its ordering. A batch is checked against
`maxDocsPerCollection` per collection (net of its own deletes), and a conditional delete that loses mid-batch on a
non-atomic store is a `conflict` carrying the `applied` count. The browser `sample` provider ends every subscription
when a run finishes, joins one, or answers from cache, so a page no longer runs out of its 64 host subscription slots.
