import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiHandler } from '../src/http/api.ts';
import { createArtifactTools } from '../src/mcp/tools.ts';
import { bearerAuth } from '../src/mcp/auth.ts';
import { createMemoryTicketLedger } from '../src/adapters/memory/tickets.ts';
import { getArtifact, publishArtifact, updateArtifact } from '../src/application/artifacts.ts';
import { redeemUpload, mintUploadTicket } from '../src/application/upload.ts';
import { normalizeFragment } from '../src/domain/policy/fragment.ts';
import { DEFAULT_LIMITS } from '../src/domain/policy/contract.ts';
import { memoryHarness, PAGE } from './helpers.ts';

const BASE = 'https://kit.test';
const FRAGMENT = '<title>Q</title><style>b{}</style><h1>Hi</h1>';

async function setup(options: { maxBytes?: number; tickets?: boolean } = {}) {
  const h = await memoryHarness();
  let nowMs = Date.UTC(2026, 11, 4, 12, 0, 0);
  const deps = {
    ...h.deps,
    ...(options.maxBytes ? { limits: { ...DEFAULT_LIMITS, maxBytes: options.maxBytes } } : {}),
    runtime: { ...h.deps.runtime, now: () => new Date(nowMs) },
    caps: { ...h.deps.caps, ...(options.tickets === false ? {} : { tickets: createMemoryTicketLedger() }) },
  };
  const auth = bearerAuth({ tok_sean: 'alex', tok_other: 'other', tok_admin: 'admin' });
  const api = createApiHandler({ deps, auth, baseUrl: BASE });
  const tools = createArtifactTools(deps, { auth, baseUrl: BASE });
  const as = (token: string) => ({ authorization: `Bearer ${token}` });
  const mint = async (token: string, body: Record<string, unknown>) => {
    const r = await api(new Request(`${BASE}/api/uploads`, { method: 'POST', headers: { ...as(token), 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const put = (url: string, body: BodyInit | null, headers: Record<string, string> = {}) =>
    api(new Request(url.startsWith('http') ? url : `${BASE}${url}`, { method: 'PUT', body, headers }));
  return { ...h, deps, api, tools, auth, mint, put, as, advance: (seconds: number) => void (nowMs += seconds * 1000) };
}

test('a publish ticket: mint, PUT the page with no credential, and the artifact exists, owned by the minter', async () => {
  const { mint, put, deps } = await setup();
  const minted = await mint('tok_sean', { operation: 'publish', title: 'Big page', capabilities: { db: {} }, normalize: true });
  assert.equal(minted.status, 201);
  assert.match(minted.body.url, /^https:\/\/kit\.test\/api\/artifacts\/new\/upload\/ut1\./);
  assert.equal(minted.body.maxBytes, DEFAULT_LIMITS.maxBytes);

  const response = await put(minted.body.url, FRAGMENT, { 'content-type': 'text/html' });
  assert.equal(response.status, 201);
  const body = (await response.json()) as Record<string, any>;
  assert.equal(body.operation, 'publish');
  assert.deepEqual(Object.keys(body.capabilities), ['db']);
  const stored = await getArtifact(deps, body.id);
  assert.equal(stored.meta.owner, 'alex');
  assert.equal(stored.html, normalizeFragment(FRAGMENT));
});

test('an update ticket carries the version guard and the same checks; a stale version is a 409 and the ticket is spent', async () => {
  const { mint, put, deps } = await setup();
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  // Both tickets are minted while version 1 is current, so the second one goes stale between mint and redeem.
  const fresh = await mint('tok_sean', { operation: 'update', id: meta.id, expectedVersion: 1 });
  const stale = await mint('tok_sean', { operation: 'update', id: meta.id, expectedVersion: 1 });
  const ok = await put(fresh.body.url, PAGE.replace('Hello', 'Updated'));
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { version: number }).version, 2);

  const refused = await put(stale.body.url, PAGE.replace('Hello', 'Stale'));
  assert.equal(refused.status, 409);
  assert.equal(((await refused.json()) as { currentVersion: number }).currentVersion, 2);
  assert.equal((await put(stale.body.url, PAGE)).status, 403, 'a conflict still spends the ticket');
  assert.match((await getArtifact(deps, meta.id)).html, /Updated/);
});

test('minting an update ticket checks expectedVersion now: a stale version is refused with the update\'s own error', async () => {
  const { mint, tools, deps } = await setup();
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  await updateArtifact(deps, { id: meta.id, by: 'alex', expectedVersion: 1, html: PAGE.replace('Hello', 'Two') });

  const rest = await mint('tok_sean', { operation: 'update', id: meta.id, expectedVersion: 1 });
  assert.equal(rest.status, 409);
  assert.equal(rest.body.error, 'conflict');
  assert.equal(rest.body.currentVersion, 2);
  assert.equal(rest.body.expectedVersion, 1);

  const viaTool = await tools.call('artifact_upload_url', { operation: 'update', id: meta.id, expectedVersion: 1 }, { authorization: 'Bearer tok_sean' });
  assert.equal(viaTool.isError, true);
  const error = JSON.parse(viaTool.content[0]!.text) as Record<string, unknown>;
  assert.deepEqual([error.error, error.currentVersion, error.expectedVersion], ['conflict', 2, 1]);
  // The very message an update with that version would have produced.
  const update = await updateArtifact(deps, { id: meta.id, by: 'alex', expectedVersion: 1, html: PAGE }).catch((e) => e);
  assert.equal(error.message, update.message);

  const current = await mint('tok_sean', { operation: 'update', id: meta.id, expectedVersion: 2 });
  assert.equal(current.status, 201, 'the current version mints');
});

test('minting for a caller who may not write says nothing about the version', async () => {
  const { mint, deps } = await setup();
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  const refused = await mint('tok_other', { operation: 'update', id: meta.id, expectedVersion: 99 });
  assert.equal(refused.status, 403);
  assert.equal('currentVersion' in refused.body, false);
});

test('replay: a ticket works once, including when two requests race for it', async () => {
  const { mint, put } = await setup();
  const first = await mint('tok_sean', { operation: 'publish', title: 'One' });
  assert.equal((await put(first.body.url, PAGE)).status, 201);
  const replay = await put(first.body.url, PAGE);
  assert.equal(replay.status, 403);
  assert.match(((await replay.json()) as { message: string }).message, /already used/);

  const racing = await mint('tok_sean', { operation: 'publish', title: 'Race' });
  const statuses = (await Promise.all([put(racing.body.url, PAGE), put(racing.body.url, PAGE), put(racing.body.url, PAGE)])).map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, 403, 403]);
});

test('expiry: a ticket past its time is refused with a message that says to ask again', async () => {
  const { mint, put, advance } = await setup();
  const minted = await mint('tok_sean', { operation: 'publish', title: 'Late', ttlSeconds: 30 });
  advance(31);
  const response = await put(minted.body.url, PAGE);
  assert.equal(response.status, 403);
  assert.match(((await response.json()) as { message: string }).message, /expired/);
});

test('the ttl is clamped: an hour is asked for, fifteen minutes is the most given', async () => {
  const { mint, deps } = await setup();
  const minted = await mint('tok_sean', { operation: 'publish', title: 'T', ttlSeconds: 3600 });
  const now = Math.floor(deps.runtime.now().getTime() / 1000);
  assert.equal(minted.body.expiresAt, now + 900);
});

test('wrong artifact: a ticket for one artifact is refused on another path, and is not burned by the attempt', async () => {
  const { mint, put, deps } = await setup();
  const a = await publishArtifact(deps, { title: 'A', html: PAGE, owner: 'alex' });
  const b = await publishArtifact(deps, { title: 'B', html: PAGE, owner: 'alex' });
  const ticketA = await mint('tok_sean', { operation: 'update', id: a.meta.id, expectedVersion: 1 });
  const onB = ticketA.body.url.replace(`/${a.meta.id}/`, `/${b.meta.id}/`);
  assert.equal((await put(onB, PAGE.replace('Hello', 'X'))).status, 403);
  const asNew = ticketA.body.url.replace(`/${a.meta.id}/`, '/new/');
  assert.equal((await put(asNew, PAGE)).status, 403, 'an update ticket cannot publish');
  assert.equal((await put(ticketA.body.url, PAGE.replace('Hello', 'Fine'))).status, 200, 'still good for its own artifact');
  assert.match((await getArtifact(deps, b.meta.id)).html, /Hello/);
});

test('forged, altered and foreign tickets never reach the ledger', async () => {
  const { mint, put } = await setup();
  const minted = await mint('tok_sean', { operation: 'publish', title: 'T' });
  const ticket = minted.body.ticket as string;
  const [v, id, scope, exp, sig] = ticket.split('.');
  assert.equal((await put(`/api/artifacts/new/upload/${v}.${id}.${scope}.${Number(exp) + 600}.${sig}`, PAGE)).status, 403, 'longer expiry, same signature');
  assert.equal((await put(`/api/artifacts/new/upload/${ticket.slice(0, -2)}xx`, PAGE)).status, 403, 'bad signature');
  assert.equal((await put('/api/artifacts/new/upload/nonsense', PAGE)).status, 403);
  assert.equal((await put(minted.body.url, PAGE)).status, 201, 'the real one is unaffected');
});

test('size: an honest oversize is a 413 that keeps the ticket; one with no declared length is cut off at the cap and spends it', async () => {
  const { mint, put } = await setup({ maxBytes: 2_000 });
  const minted = await mint('tok_sean', { operation: 'publish', title: 'T' });
  assert.equal(minted.body.maxBytes, 2_000);
  const big = PAGE.replace('World', 'x'.repeat(3_000));

  // A real server sets Content-Length; an in-process Request does not, so state it.
  const honest = await put(minted.body.url, big, { 'content-length': String(new TextEncoder().encode(big).length) });
  assert.equal(honest.status, 413);
  assert.equal((await put(minted.body.url, PAGE)).status, 201, 'declared-size refusal kept the ticket');

  // No Content-Length (chunked, or a client that lies): the read itself is capped and the ticket is spent.
  const second = await mint('tok_sean', { operation: 'publish', title: 'T2' });
  const lying = await put(second.body.url, big);
  assert.equal(lying.status, 413);
  assert.equal((await put(second.body.url, PAGE)).status, 403);
});

test('size: the cap counts bytes, not characters', async () => {
  const { mint, put } = await setup({ maxBytes: 2_000 });
  const minted = await mint('tok_sean', { operation: 'publish', title: 'T' });
  // 900 euro signs are 900 characters but 2,700 bytes.
  const wide = PAGE.replace('World', '\u20ac'.repeat(900));
  assert.ok(wide.length < 2_000);
  assert.equal((await put(minted.body.url, wide)).status, 413);
});

test('levels: a stranger cannot mint an update; an admin grant can; a withdrawn grant fails at redeem', async () => {
  const { mint, put, deps } = await setup();
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  assert.equal((await mint('tok_other', { operation: 'update', id: meta.id, expectedVersion: 1 })).status, 403);

  await deps.caps!.grants!.put({ artifactId: meta.id, subject: { kind: 'principal', id: 'admin' }, level: 'admin' } as never);
  const granted = await mint('tok_admin', { operation: 'update', id: meta.id, expectedVersion: 1 });
  assert.equal(granted.status, 201);
  await deps.caps!.grants!.remove(meta.id, { kind: 'principal', id: 'admin' } as never);
  assert.equal((await put(granted.body.url, PAGE.replace('Hello', 'Sneaky'))).status, 403);
  assert.match((await getArtifact(deps, meta.id)).html, /Hello/);

  await deps.caps!.grants!.put({ artifactId: meta.id, subject: { kind: 'principal', id: 'admin' }, level: 'admin' } as never);
  const again = await mint('tok_admin', { operation: 'update', id: meta.id, expectedVersion: 1 });
  assert.equal((await put(again.body.url, PAGE.replace('Hello', 'Allowed'))).status, 200);
});

test('a deployment with no ledger says so instead of pretending', async () => {
  const { mint } = await setup({ tickets: false });
  const minted = await mint('tok_sean', { operation: 'publish', title: 'T' });
  assert.equal(minted.status, 501);
  assert.match(minted.body.message, /ledger/);
});

test('validation: operation, title, id and expectedVersion are required where they matter', async () => {
  const { mint, deps } = await setup();
  const { meta } = await publishArtifact(deps, { title: 'T', html: PAGE, owner: 'alex' });
  assert.equal((await mint('tok_sean', { operation: 'publish' })).status, 400);
  assert.equal((await mint('tok_sean', { operation: 'update', id: meta.id })).status, 400);
  assert.equal((await mint('tok_sean', { operation: 'update', expectedVersion: 1 })).status, 400);
  assert.equal((await mint('tok_sean', { operation: 'bogus' })).status, 400);
  assert.equal((await mint('tok_sean', { operation: 'update', id: 'art_0000000000000000', expectedVersion: 1 })).status, 404);
});

test('a non-PUT to the upload route is refused, and a body that is not UTF-8 is a 400', async () => {
  const { mint, api, put } = await setup();
  const minted = await mint('tok_sean', { operation: 'publish', title: 'T' });
  const wrong = await api(new Request(minted.body.url, { method: 'POST', body: PAGE }));
  assert.equal(wrong.status, 405);
  assert.equal((await put(minted.body.url, new Uint8Array([0xff, 0xfe, 0xfd]))).status, 400);
});

test('MCP: artifact_upload_url returns a one-time URL and publish/update take normalize', async () => {
  const { tools } = await setup();
  const names = tools.specs.map((s) => s.name);
  assert.ok(names.includes('artifact_upload_url'));
  const ctx = { authorization: 'Bearer tok_sean' };
  const minted = await tools.call('artifact_upload_url', { operation: 'publish', title: 'Via MCP' }, ctx);
  const payload = JSON.parse(minted.content[0]!.text) as Record<string, any>;
  assert.equal(payload.singleUse, true);
  assert.match(payload.url, /^https:\/\/kit\.test\/api\/artifacts\/new\/upload\/ut1\./);
  assert.match(payload.expiresAt, /^2026-12-04T12:05:00/);

  const refused = await tools.call('artifact_publish', { title: 'F', html: FRAGMENT }, ctx);
  assert.equal(refused.isError, true);
  const wrapped = await tools.call('artifact_publish', { title: 'F', html: FRAGMENT, normalize: true }, ctx);
  assert.ok(!wrapped.isError);

  const bad = await tools.call('artifact_upload_url', { operation: 'update' }, ctx);
  assert.equal(bad.isError, true);
});

test('ledger: take is single-use and respects expiry', async () => {
  const ledger = createMemoryTicketLedger();
  const record = { id: 'a', scope: 'new', operation: 'publish', owner: 'alex', expiresAt: 100, maxBytes: 10, params: {} } as const;
  await ledger.put(record);
  assert.equal((await ledger.take('a', 50))?.id, 'a');
  assert.equal(await ledger.take('a', 50), null);
  await ledger.put({ ...record, id: 'b' });
  assert.equal(await ledger.take('b', 101), null);
  assert.equal(ledger.capabilities.atomicTake, true);
});

/* ── ticket ids and the signer domain are the host's to choose (ADR 0012) ───────────────────────────────────── */

const body = (page: string) => ({ ticket: '', scope: '', read: async () => page, declaredBytes: null }) as const;

test('a host id generator and ticket domain: the kit mints a ticket the host can verify, and redeems its own', async () => {
  const { deps } = await setup();
  const hostDeps = {
    ...deps,
    ticketDomain: 'host-ticket',
    runtime: { ...deps.runtime, ids: { ...deps.runtime.ids, ticketId: () => 'tk_0123456789abcdef' } },
  };
  const minted = await mintUploadTicket(hostDeps, { operation: 'publish', by: 'alex', title: 'Host ticket' });
  const cut = minted.ticket.lastIndexOf('.');
  const payload = minted.ticket.slice(0, cut);
  // What a host's own route sees: its domain, its id, the scope, the expiry, and a signature from the shared signer.
  assert.match(payload, /^host-ticket\.tk_0123456789abcdef\.new\.\d+$/);
  assert.equal(await deps.runtime.signer.verify(payload, minted.ticket.slice(cut + 1)), true);

  const redeemed = await redeemUpload(hostDeps, { ...body(PAGE), ticket: minted.ticket, scope: minted.scope });
  assert.equal(redeemed.operation, 'publish');
  assert.equal(redeemed.meta.title, 'Host ticket');
});

test('a host-signed ticket in its own domain redeems through the kit, and a ticket in another domain does not', async () => {
  const { deps } = await setup();
  const hostDeps = { ...deps, ticketDomain: 'host-ticket' };
  const now = Math.floor(deps.runtime.now().getTime() / 1000);
  await deps.caps.tickets!.put({ id: 'host-made-id', scope: 'new', operation: 'publish', owner: 'alex', expiresAt: now + 60, maxBytes: 1000, params: { title: 'From host' } });
  const payload = `host-ticket.host-made-id.new.${now + 60}`;
  const ticket = await deps.runtime.signer.sign(payload);
  const redeemed = await redeemUpload(hostDeps, { ...body(PAGE), ticket, scope: 'new' });
  assert.equal(redeemed.meta.title, 'From host');

  await deps.caps.tickets!.put({ id: 'other', scope: 'new', operation: 'publish', owner: 'alex', expiresAt: now + 60, maxBytes: 1000, params: { title: 'X' } });
  const foreign = await deps.runtime.signer.sign(`ut1.other.new.${now + 60}`);
  await assert.rejects(redeemUpload(hostDeps, { ...body(PAGE), ticket: foreign, scope: 'new' }), /not valid/);
});

test('defaults unchanged: ut1, the share-token generator, and a ticket signed by hand before this option existed still redeems', async () => {
  const { deps } = await setup();
  const minted = await mintUploadTicket(deps, { operation: 'publish', by: 'alex', title: 'Default' });
  const payload = minted.ticket.slice(0, minted.ticket.lastIndexOf('.'));
  const [domain, id] = payload.split('.');
  assert.equal(domain, 'ut1');
  assert.match(id!, /^[a-z0-9]{43}$|^share/, 'the ticket id is the share-token generator\'s');

  const now = Math.floor(deps.runtime.now().getTime() / 1000);
  await deps.caps.tickets!.put({ id: 'legacy', scope: 'new', operation: 'publish', owner: 'alex', expiresAt: now + 60, maxBytes: 1000, params: { title: 'Legacy' } });
  const legacy = await deps.runtime.signer.sign(`ut1.legacy.new.${now + 60}`);
  assert.equal((await redeemUpload(deps, { ...body(PAGE), ticket: legacy, scope: 'new' })).meta.title, 'Legacy');
});

test('a ticket domain or id that would break the signed payload is refused at mint', async () => {
  const { deps } = await setup();
  await assert.rejects(mintUploadTicket({ ...deps, ticketDomain: 'a.b' }, { operation: 'publish', by: 'alex', title: 'T' }), /ticketDomain/);
  await assert.rejects(mintUploadTicket({ ...deps, ticketDomain: '' }, { operation: 'publish', by: 'alex', title: 'T' }), /ticketDomain/);
  // A dot would split the payload; a slash, `?`, `#` or `%` would not survive as one URL path segment.
  for (const bad of ['has.dot', 'host/ticket', 'a?b', 'a#b', 'a%2Fb', 'a b', '', 'x'.repeat(129)]) {
    const odd = { ...deps, runtime: { ...deps.runtime, ids: { ...deps.runtime.ids, ticketId: () => bad } } };
    await assert.rejects(mintUploadTicket(odd, { operation: 'publish', by: 'alex', title: 'T' }), /ticket id/, JSON.stringify(bad));
  }
  const fine = { ...deps, runtime: { ...deps.runtime, ids: { ...deps.runtime.ids, ticketId: () => '0b8e6f1c-4d2a-4c3b-9e7f-1a2b3c4d5e6f' } } };
  assert.match((await mintUploadTicket(fine, { operation: 'publish', by: 'alex', title: 'T' })).path, /^\/api\/artifacts\/new\/upload\/ut1\.0b8e6f1c-4d2a-4c3b-9e7f-1a2b3c4d5e6f\.new\./);
});

test('a host-shaped ticket id redeems through the REST route end to end', async () => {
  const { deps, auth } = await setup();
  const hostDeps = { ...deps, runtime: { ...deps.runtime, ids: { ...deps.runtime.ids, ticketId: () => '0b8e6f1c-4d2a-4c3b-9e7f-1a2b3c4d5e6f' } } };
  const api = createApiHandler({ deps: hostDeps, auth, baseUrl: BASE });
  const minted = await api(new Request(`${BASE}/api/uploads`, { method: 'POST', headers: { authorization: 'Bearer tok_sean', 'content-type': 'application/json' }, body: JSON.stringify({ operation: 'publish', title: 'Hosted id' }) }));
  const { url } = (await minted.json()) as { url: string };
  assert.match(url, /upload\/ut1\.0b8e6f1c-4d2a-4c3b-9e7f-1a2b3c4d5e6f\./);
  const put = await api(new Request(url, { method: 'PUT', body: PAGE }));
  assert.equal(put.status, 201);
});
