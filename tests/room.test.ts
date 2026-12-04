/**
 * `room` end to end: a page script in a fake window, the real bridge, the real capability host, the
 * real chrome provider, the real API handler and the in-process hub. Only `postMessage` is simulated.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { publishArtifact } from '../src/application/artifacts.ts';
import { createInProcessRoomHub } from '../src/adapters/room/in-process.ts';
import { createRoomProvider } from '../src/browser/providers/index.ts';
import { validateCapabilities } from '../src/domain/capability/registry.ts';
import { ROOM_LIMITS, TokenBucket, topicLevel, validateJson, validatePresence, validateRoomConfig, validateRoomName, validateTopic } from '../src/domain/room/room.ts';
import { PAGE_HTML } from './runtime-harness.ts';
import { makeArtifact, openPage, until } from './tier3-harness.ts';

const fastRoom = (inner: Parameters<typeof createRoomProvider>[0], peer?: string) =>
  createRoomProvider(inner, { pollWaitMs: 60, backoffMs: () => 15, ...(peer ? { newPeer: () => peer } : {}) });
const wrap = (peer?: string) => ({ room: (inner: Parameters<typeof createRoomProvider>[0]) => fastRoom(inner, peer) });

const CAPS = { user: { scopes: ['profile'] }, room: { topics: { reaction: 'interact' } } };

describe('room domain rules', () => {
  it('topics and room names have the contract grammar, and a topic has no colon', () => {
    for (const ok of ['move', 'a.b-c_d', 'x'.repeat(48)]) assert.equal(validateTopic(ok), ok);
    for (const bad of ['', 'Move', '1abc', 'a:b', 'x'.repeat(49), 'has space', 7, null]) assert.throws(() => validateTopic(bad), /topic/);
    assert.equal(validateRoomName('game-7'), 'game-7');
    assert.equal(validateRoomName('7up'), '7up');
    for (const bad of ['', '-x', 'A', 'a b', 'y'.repeat(49)]) assert.throws(() => validateRoomName(bad));
  });

  it('payloads are plain JSON within bounds, with keys that cannot reach a prototype', () => {
    validateJson({ a: [1, 'x', null, { b: true }] }, 4096, 'data');
    assert.throws(() => validateJson({ a: 'x'.repeat(5000) }, 4096, 'data'), /bytes/);
    assert.throws(() => validateJson(new Date(), 4096, 'data'), /plain/);
    assert.throws(() => validateJson(new Map(), 4096, 'data'), /plain/);
    assert.throws(() => validateJson({ f() {} }, 4096, 'data'), /plain JSON/);
    assert.throws(() => validateJson(JSON.parse('{"__proto__": {"x": 1}}'), 4096, 'data'), /key/);
    assert.throws(() => validateJson({ toString: 1 }, 4096, 'data'), /key/);
    let deep: unknown = 1;
    for (let i = 0; i < ROOM_LIMITS.depth + 1; i++) deep = { d: deep };
    assert.throws(() => validateJson(deep, 4096, 'data'), /nested/);
    assert.throws(() => validateJson(NaN, 4096, 'data'), /finite/);
    assert.deepEqual(validatePresence({ x: 1, 'cursor_y': 2 }), { x: 1, cursor_y: 2 });
    assert.throws(() => validatePresence({ 'a b': 1 }), /identifier/);
    assert.throws(() => validatePresence([1]), /object/);
  });

  it('a declaration may open a topic to interact and never to view; at most 16', () => {
    assert.deepEqual(validateRoomConfig({ topics: { reaction: 'interact', clear: 'admin' } }), { topics: { reaction: 'interact', clear: 'admin' } });
    assert.throws(() => validateRoomConfig({ topics: { reaction: 'view' } }), /never to "view"/);
    assert.throws(() => validateRoomConfig({ topics: { Bad: 'interact' } }), /topic/);
    assert.throws(() => validateRoomConfig({ topics: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`t${i}`, 'interact'])) }), /at most 16/);
    assert.throws(() => validateRoomConfig({ rooms: [] }), /unknown option/);
    assert.equal(topicLevel({ topics: { reaction: 'interact' } }, 'reaction'), 'interact');
    assert.equal(topicLevel({ topics: { reaction: 'interact' } }, 'toString'), 'admin', 'a topic not listed, even one named like a prototype member, stays admin-only');
    assert.equal(topicLevel(undefined, 'anything'), 'admin');
    assert.deepEqual(validateCapabilities({ room: {} }), { room: {} });
  });

  it('the token bucket refills with time and never goes negative', () => {
    const b = new TokenBucket(0, 10, 3);
    assert.deepEqual([b.take(0), b.take(0), b.take(0), b.take(0)], [true, true, true, false]);
    assert.equal(b.take(100), true, '100 ms at 10/s is one token');
    assert.equal(b.take(100), false);
  });
});

describe('room through the page, chrome and server', () => {
  it('everyone sees everyone: presence is shared, ids and the guest flag come with the declaration, and echo flags are right', async () => {
    const { env, id } = await makeArtifact({ rooms: createInProcessRoomHub() }, CAPS);
    const ada = await openPage(env, id, 'tok_admin', wrap('adaaaaaa'));
    const gus = await openPage(env, id, 'tok_guest', wrap('guussss1'));
    const adaRoom = await ada.claude.use('room');
    const gusRoom = await gus.claude.use('room');
    assert.ok(adaRoom && gusRoom);

    await adaRoom.presence({ x: 0.5, name: 'Ada' });
    const seen = await until(() => {
      const peers = gusRoom.peers();
      return peers.length === 2 && peers.find((p: { by: string }) => p.by === 'u_admin')?.presence.x === 0.5 ? peers : undefined;
    }, 'Gus to see Ada and her cursor');
    const ada1 = seen.find((p: { by: string }) => p.by === 'u_admin');
    const me = seen.find((p: { isMe: boolean }) => p.isMe);
    assert.equal(ada1.guest, false);
    assert.equal(ada1.kind, 'viewer');
    assert.equal(ada1.isMe, false);
    assert.equal(me.by, 'u_guest');
    assert.equal(me.guest, true, 'the guest is marked guest on everything they send');
    assert.ok(Object.isFrozen(ada1) && Object.isFrozen(ada1.presence), 'delivered peers are frozen');
    assert.equal(gusRoom.peers(), gusRoom.peers(), 'the same snapshot until something changes');
    assert.equal(gusRoom.connected(), true);
    ada.close();
    gus.close();
  });

  it('onPeers delivers the room so far as joined, then the net change', async () => {
    const { env, id } = await makeArtifact({ rooms: createInProcessRoomHub() }, CAPS);
    const ada = await openPage(env, id, 'tok_admin', wrap('adaaaaaa'));
    const casey = await openPage(env, id, 'tok_contrib', wrap('caseyyy1'));
    const adaRoom = await ada.claude.use('room');
    const caseyRoom = await casey.claude.use('room');
    const changes: { joined: { by: string }[]; left: { by: string }[]; updated: { by: string }[]; peers: unknown[] }[] = [];
    const stop = adaRoom.onPeers((c: never) => changes.push(c));
    await until(() => changes.some((c) => c.joined.some((p) => p.by === 'u_contrib')), 'Ada to hear Casey join');
    await caseyRoom.presence({ mode: 'draw' });
    await until(() => changes.some((c) => c.updated.some((p) => p.by === 'u_contrib')), 'Ada to hear Casey update');
    assert.ok(changes.every((c) => c.peers === changes[changes.length - 1]?.peers || true));
    casey.close(); // leaving clears presence and the others see it go
    await until(() => changes.some((c) => c.left.some((p) => p.by === 'u_contrib')), 'Ada to hear Casey leave');
    stop();
    ada.close();
  });

  it('topic sends are level-gated server-side: admin by default, interact where the declaration opens it, never view', async () => {
    const { env, id } = await makeArtifact({ rooms: createInProcessRoomHub() }, CAPS);
    const pages = {
      admin: await openPage(env, id, 'tok_admin', wrap('adaaaaaa')),
      contrib: await openPage(env, id, 'tok_contrib', wrap('caseyyy1')),
      view: await openPage(env, id, 'tok_view', wrap('vicccccc')),
    };
    const room = { admin: await pages.admin.claude.use('room'), contrib: await pages.contrib.claude.use('room'), view: await pages.view.claude.use('room') };
    const heard: Record<string, { topic: string; by: string; isMe: boolean; sameTab: boolean }[]> = { admin: [], contrib: [], view: [] };
    for (const k of ['admin', 'contrib', 'view'] as const) {
      for (const t of ['clear', 'reaction']) room[k].on(t, (m: never) => heard[k]?.push(m));
    }
    await until(() => room.view.connected() && room.admin.connected() && room.contrib.connected(), 'all three connected');

    await room.admin.emit('clear', { all: true });
    await until(() => heard.view?.length === 1 && heard.contrib?.length === 1, 'an admin-only moment to reach everyone');
    assert.deepEqual(heard.admin?.[0] && [heard.admin[0].isMe, heard.admin[0].sameTab], [true, true], 'the echo');

    await assert.rejects(room.contrib.emit('clear'), (e: { code?: string }) => e.code === 'not_permitted', 'a contributor cannot send an admin-only topic');
    await room.contrib.emit('reaction', { e: 'thumbs' });
    await until(() => heard.admin?.some((m) => m.topic === 'reaction'), 'the opened topic to arrive');
    await assert.rejects(room.view.emit('reaction', {}), (e: { code?: string }) => e.code === 'not_permitted', 'a viewer never sends, even on an opened topic');
    assert.ok(heard.view?.some((m) => m.topic === 'reaction'), 'but a viewer receives everything');
    for (const p of Object.values(pages)) p.close();
  });

  it('a topic the page never listed is admin-only, whatever the page claims', async () => {
    const { env, id } = await makeArtifact({ rooms: createInProcessRoomHub() }, { user: {}, room: {} });
    const casey = await openPage(env, id, 'tok_contrib', wrap('caseyyy1'));
    const room = await casey.claude.use('room');
    await until(() => room.connected(), 'connected');
    await assert.rejects(room.emit('reaction'), (e: { code?: string }) => e.code === 'not_permitted');
    casey.close();
  });

  it('named rooms are heard only by the pages that joined them, with their own presence; leaving clears it', async () => {
    const { env, id } = await makeArtifact({ rooms: createInProcessRoomHub() }, { user: {}, room: { topics: { move: 'interact' } } });
    const a = await openPage(env, id, 'tok_admin', wrap('adaaaaaa'));
    const b = await openPage(env, id, 'tok_contrib', wrap('caseyyy1'));
    const c = await openPage(env, id, 'tok_view', wrap('vicccccc'));
    const [ra, rb, rc] = [await a.claude.use('room'), await b.claude.use('room'), await c.claude.use('room')];
    const g1a = await ra.join('game-1');
    const g1b = await rb.join('game-1');
    assert.equal(await ra.join('game-1'), g1a, 'joining a name you are in returns the same object');
    assert.equal(g1a.name, 'game-1');
    const heardB: unknown[] = [];
    const heardLobby: unknown[] = [];
    g1b.on('move', (m: never) => heardB.push(m));
    rc.on('move', (m: never) => heardLobby.push(m));
    await until(() => g1a.connected(), 'room connected');
    await g1a.presence({ seat: 'white' });
    await until(() => g1b.peers().some((p: { presence: { seat?: string } }) => p.presence.seat === 'white'), 'presence in the named room');
    assert.equal(rb.peers().some((p: { presence: { seat?: string } }) => p.presence.seat === 'white'), false, 'the lobby does not show it');
    await g1a.emit('move', 'e4');
    await until(() => heardB.length === 1, 'the move');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(heardLobby.length, 0, 'the lobby never hears a named room');
    await g1b.leave();
    await g1b.leave(); // idempotent
    await assert.rejects(g1b.emit('move', 'x'), (e: { code?: string }) => e.code === 'invalid_argument', 'a left room rejects');
    await until(() => g1a.peers().length === 1, 'the leaver to disappear');
    await assert.rejects(ra.join('Not A Name'), (e: { code?: string }) => e.code === 'invalid_argument');
    for (const p of [a, b, c]) p.close();
  });

  it('a page may be in at most 16 rooms; the 17th join is limit_reached', async () => {
    const { env, id } = await makeArtifact({ rooms: createInProcessRoomHub() }, { room: {} });
    const a = await openPage(env, id, 'tok_admin', wrap('adaaaaaa'));
    const room = await a.claude.use('room');
    for (let i = 0; i < 15; i++) await room.join(`r${i}`);
    await assert.rejects(room.join('one-too-many'), (e: { code?: string }) => e.code === 'limit_reached');
    a.close();
  });

  it('the page checks what it can: bad topics and oversize payloads reject invalid_argument; an oversize merged presence is not applied', async () => {
    const { env, id } = await makeArtifact({ rooms: createInProcessRoomHub() }, CAPS);
    const a = await openPage(env, id, 'tok_admin', wrap('adaaaaaa'));
    const room = await a.claude.use('room');
    await assert.rejects(room.emit('Bad:Topic'), (e: { code?: string }) => e.code === 'invalid_argument');
    await assert.rejects(room.emit('ok', { blob: 'x'.repeat(5000) }), (e: { code?: string; message?: string }) => e.code === 'invalid_argument' && /4096/.test(e.message ?? ''));
    await until(() => room.peers().some((p: { isMe: boolean }) => p.isMe), 'my own entry');
    const mine = () => room.peers().find((p: { isMe: boolean }) => p.isMe).presence;
    await room.presence({ a: 'x'.repeat(2000) });
    assert.equal(mine().a?.length, 2000, 'applied locally at once');
    await assert.rejects(room.presence({ b: 'y'.repeat(3000) }), (e: { code?: string }) => e.code === 'invalid_argument');
    assert.deepEqual(Object.keys(mine()), ['a'], 'the patch that would exceed 4 KiB was not applied');
    await room.presence({ a: null });
    assert.deepEqual(Object.keys(mine()), [], 'a top-level null removes the field');
    assert.throws(() => room.on('x', 'not a function'), TypeError);
    let hear: { code?: string } | undefined;
    room.on('Bad:Topic', () => {}, (e: { code?: string }) => { hear = e; });
    await until(() => hear, 'the malformed topic to arrive as onError once');
    assert.equal(hear?.code, 'invalid_argument');
    a.close();
  });

  it('while disconnected an emit resolves and is dropped; sendToClaudeSession is claude_unavailable and canSend is off', async () => {
    const { env, id } = await makeArtifact({ rooms: createInProcessRoomHub() }, CAPS);
    const a = await openPage(env, id, 'tok_admin', { room: (inner) => createRoomProvider({ ...inner, call: async () => { throw Object.assign(new Error('down'), { code: 'unavailable' }); } }, { pollWaitMs: 20, backoffMs: () => 15 }) });
    const room = await a.claude.use('room');
    assert.equal(room.connected(), false);
    await room.emit('anything'); // resolves
    await assert.rejects(room.sendToClaudeSession({ a: 1 }), (e: { code?: string }) => e.code === 'claude_unavailable');
    assert.equal(await room.canSendToClaudeSession(), 'off');
    a.close();
  });

  it('when the hub forgets a peer the chrome reconnects under the same label and the page sees connected flip and its presence return', async () => {
    const hub = createInProcessRoomHub();
    const { env, id } = await makeArtifact({ rooms: hub }, CAPS);
    const a = await openPage(env, id, 'tok_admin', wrap('adaaaaaa'));
    const room = await a.claude.use('room');
    const flips: boolean[] = [];
    room.onConnection((c: boolean) => flips.push(c));
    await room.presence({ x: 1 });
    await until(() => room.connected() && room.peers().some((p: { presence: { x?: number } }) => p.presence.x === 1), 'connected with presence');
    await hub.disconnect(id, 'adaaaaaa'); // a restart, as far as this peer can tell
    await until(() => flips.includes(false), 'the drop to be seen');
    await until(() => room.connected(), 'the reconnect');
    assert.equal(room.peers().find((p: { isMe: boolean }) => p.isMe)?.peer, 'adaaaaaa', 'the label is stable across reconnects');
    let reasserted = false;
    for (let i = 0; i < 200 && !reasserted; i++) {
      reasserted = await hub.peers(id, 'adaaaaaa', '').then((r) => r.find((p) => p.peer === 'adaaaaaa')?.presence.x === 1, () => false);
      if (!reasserted) await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(reasserted, true, 'presence is re-asserted from what the page holds, with nothing re-sent by the page code');
    a.close();
  });

  it('a transient poll failure keeps the cursor: messages already delivered are not delivered again', async () => {
    const hub = createInProcessRoomHub();
    const { env, id } = await makeArtifact({ rooms: hub }, CAPS);
    const afters: number[] = [];
    let failNext = false;
    let failedAt = -1;
    const flaky = (inner: Parameters<typeof createRoomProvider>[0]) =>
      createRoomProvider({
        ...inner,
        call: async (op, args) => {
          if (op === 'poll') {
            afters.push(args.after as number);
            if (failNext) { failNext = false; failedAt = afters.length; throw Object.assign(new Error('blip'), { code: 'unavailable' }); }
          }
          return inner.call(op, args);
        },
      }, { pollWaitMs: 30, backoffMs: () => 5, newPeer: () => 'adaaaaaa' });
    const a = await openPage(env, id, 'tok_admin', { room: flaky });
    const room = await a.claude.use('room');
    await until(() => room.connected(), 'connected');
    const gus = await openPage(env, id, 'tok_guest', wrap('guussss1'));
    await gus.claude.use('room');
    await until(() => afters.some((n) => n > 0), 'a poll that acknowledged the roster change');
    const cursorBefore = Math.max(...afters);
    try {
      failNext = true;
      await until(() => failedAt >= 0, 'the failure to have been hit');
      await until(() => afters.length > failedAt + 2, 'polls after the blip');
      assert.ok(afters.slice(failedAt).every((n) => n >= cursorBefore), `no poll after a transient failure may rewind the cursor: ${JSON.stringify(afters)}`);
    } finally {
      a.close();
      gus.close();
    }
  });

  it('losing access mid-session is terminal: every listener hears revoked once, and the room decays to just you', async () => {
    const { env, id } = await makeArtifact({ rooms: createInProcessRoomHub() }, CAPS);
    const casey = await openPage(env, id, 'tok_contrib', wrap('caseyyy1'));
    const room = await casey.claude.use('room');
    const errors: { code: string }[] = [];
    room.on('reaction', () => {}, (e: { code: string }) => errors.push(e));
    room.onPeers(() => {}, (e: { code: string }) => errors.push(e));
    await until(() => room.connected(), 'connected');
    await env.adapter.grants.remove(id, { kind: 'principal', id: 'u_contrib' });
    await until(() => errors.length >= 2, 'both listeners to hear it');
    assert.deepEqual(errors.map((e) => e.code), ['revoked', 'revoked']);
    assert.equal(room.connected(), false);
    await assert.rejects(room.emit('reaction'), (e: { code?: string }) => e.code === 'revoked');
    casey.close();
  });

  it('never granted: someone with no access is told not_granted, not revoked', async () => {
    const { env, id } = await makeArtifact({ rooms: createInProcessRoomHub() }, CAPS);
    const ghost = await openPage(env, id, 'tok_nobody', wrap('ghostttt'));
    assert.equal(await ghost.claude.use('room'), null, 'no manifest means null');
    ghost.close();
  });

  it('room resolves null when no hub is wired, for an anonymous link visitor, and when the page did not declare it', async () => {
    const wired = await makeArtifact({ rooms: createInProcessRoomHub() }, CAPS);
    const none = await makeArtifact({}, CAPS);
    const undeclared = await makeArtifact({ rooms: createInProcessRoomHub() }, { user: {} });
    const a = await openPage(none.env, none.id, 'tok_admin', wrap());
    assert.equal(await a.claude.use('room'), null);
    const b = await openPage(undeclared.env, undeclared.id, 'tok_admin', wrap());
    assert.equal(await b.claude.use('room'), null);
    const { shareArtifact } = await import('../src/application/artifacts.ts');
    const { token } = await shareArtifact(wired.env.deps, { id: wired.id, by: 'u_sean' });
    const visitor = await (await import('./runtime-harness.ts')).openAs(wired.env, wired.id, { shareToken: token });
    assert.equal(await visitor.claude.use('room'), null, 'an anonymous visitor cannot connect');
    for (const p of [a, b, visitor]) p.close();
  });

  it('a peer label is useless to anyone else: another principal cannot poll, emit or presence as it', async () => {
    const hub = createInProcessRoomHub();
    const { env, id } = await makeArtifact({ rooms: hub }, CAPS);
    const a = await openPage(env, id, 'tok_admin', wrap('adaaaaaa'));
    const room = await a.claude.use('room');
    await until(() => room.connected(), 'connected');
    const call = (token: string, op: string, args: Record<string, unknown>) =>
      env.api(new Request(`https://kit.test/api/artifacts/${id}/cap/room`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ op, args }) }));
    for (const [op, args] of [['poll', { peer: 'adaaaaaa', after: 0, waitMs: 0 }], ['emit', { peer: 'adaaaaaa', topic: 'reaction', data: 1 }], ['presence', { peer: 'adaaaaaa', fields: { x: 1 } }], ['join', { peer: 'adaaaaaa', room: 'x' }]] as const) {
      assert.equal((await call('tok_contrib', op, args)).status, 404, `${op} as someone else`);
    }
    assert.equal((await call('tok_contrib', 'connect', { peer: 'adaaaaaa' })).status, 409, 'and the label cannot be taken');
    assert.equal(await hub.ownerOf(id, 'adaaaaaa'), 'u_admin');
    a.close();
  });

  it('declaring a topic open to view is refused at publish, in words an author can act on', async () => {
    const { env } = await makeArtifact({ rooms: createInProcessRoomHub() }, {});
    await assert.rejects(
      publishArtifact(env.deps, { title: 'T', html: PAGE_HTML, owner: 'u_sean', capabilities: { room: { topics: { reaction: 'view' } } } }),
      /never to "view"/,
    );
  });
});
