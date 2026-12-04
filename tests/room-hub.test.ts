/**
 * The `RoomHub` port, as a conformance suite: every adapter in the list below must pass every case, so
 * a Durable Object or Redis hub is judged by the same rules as the in-process one. If one cannot pass,
 * the port is wrong.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createInProcessRoomHub } from '../src/adapters/room/in-process.ts';
import type { RoomHub, RoomIdentity, RoomItem } from '../src/ports/index.ts';

interface Factory { readonly name: string; make(clock: { now: number }, limits?: Parameters<typeof createInProcessRoomHub>[0] extends infer O ? (O extends { limits?: infer L } ? L : never) : never): RoomHub }

const HUBS: Factory[] = [
  { name: 'in-process', make: (clock, limits) => createInProcessRoomHub({ now: () => clock.now, idleMs: 10_000, ...(limits ? { limits } : {}) }) },
];

const ART = 'art_one';
const who = (peer: string, owner = `u_${peer}`, extra: Partial<RoomIdentity> = {}): RoomIdentity => ({ peer, owner, by: owner, guest: false, kind: 'viewer', ...extra });
const messages = (items: readonly RoomItem[]) => items.filter((i): i is Extract<RoomItem, { kind: 'message' }> => i.kind === 'message');

for (const { name, make } of HUBS) {
  describe(`RoomHub conformance: ${name}`, () => {
    it('a connected peer is in the lobby and sees itself', async () => {
      const hub = make({ now: 0 });
      await hub.connect(ART, who('aaaaaaaa'));
      const roster = await hub.peers(ART, 'aaaaaaaa', '');
      assert.deepEqual(roster.map((p) => [p.peer, p.isMe, p.sameTab, p.presence]), [['aaaaaaaa', true, true, {}]]);
    });

    it('an emit reaches everyone in the room, the sender included, and carries the sender relative to each reader', async () => {
      const hub = make({ now: 0 });
      await hub.connect(ART, who('aaaaaaaa'));
      await hub.connect(ART, who('bbbbbbbb'));
      await hub.connect(ART, who('cccccccc', 'u_aaaaaaaa')); // the first person's second tab
      assert.equal(await hub.emit(ART, 'aaaaaaaa', '', 'hello', { n: 1 }), true);
      const seen = async (peer: string) => messages((await hub.poll(ART, peer, { after: 0, waitMs: 0 })).items);
      const a = (await seen('aaaaaaaa'))[0];
      const b = (await seen('bbbbbbbb'))[0];
      const c = (await seen('cccccccc'))[0];
      assert.deepEqual(a?.data, { n: 1 });
      assert.deepEqual([a?.from.isMe, a?.from.sameTab], [true, true], 'echo to the same tab');
      assert.deepEqual([b?.from.isMe, b?.from.sameTab], [false, false]);
      assert.deepEqual([c?.from.isMe, c?.from.sameTab], [true, false], 'the other tab is me but not this tab');
    });

    it('nothing sent before a peer joined is delivered to it, and nothing is replayed after it was acknowledged', async () => {
      const hub = make({ now: 0 });
      await hub.connect(ART, who('aaaaaaaa'));
      await hub.emit(ART, 'aaaaaaaa', '', 'early', 1);
      await hub.connect(ART, who('bbbbbbbb'));
      assert.equal(messages((await hub.poll(ART, 'bbbbbbbb', { after: 0, waitMs: 0 })).items).length, 0);
      const first = await hub.poll(ART, 'aaaaaaaa', { after: 0, waitMs: 0 });
      assert.equal(messages(first.items).length, 1);
      assert.equal(messages((await hub.poll(ART, 'aaaaaaaa', { after: 0, waitMs: 0 })).items).length, 1, 'a poll whose reply was lost is simply repeated');
      assert.equal(messages((await hub.poll(ART, 'aaaaaaaa', { after: first.cursor, waitMs: 0 })).items).length, 0, 'acknowledged means gone');
      assert.equal(messages((await hub.poll(ART, 'aaaaaaaa', { after: 0, waitMs: 0 })).items).length, 0, 'and it is not replayed');
    });

    it('presence is one object per peer per room, shown to everyone, and cleared when the peer leaves', async () => {
      const hub = make({ now: 0 });
      await hub.connect(ART, who('aaaaaaaa'));
      await hub.connect(ART, who('bbbbbbbb'));
      await hub.setPresence(ART, 'aaaaaaaa', '', { x: 1, mode: 'draw' });
      await hub.setPresence(ART, 'aaaaaaaa', '', { x: 2 });
      const seenByB = await hub.peers(ART, 'bbbbbbbb', '');
      assert.deepEqual(seenByB.find((p) => p.peer === 'aaaaaaaa')?.presence, { x: 2 }, 'the whole object is replaced');
      await hub.disconnect(ART, 'aaaaaaaa');
      assert.deepEqual((await hub.peers(ART, 'bbbbbbbb', '')).map((p) => p.peer), ['bbbbbbbb']);
    });

    it('a change to who is here or what they show is one coalesced marker, with the whole roster resolved when read', async () => {
      const hub = make({ now: 0 });
      await hub.connect(ART, who('aaaaaaaa'));
      const base = (await hub.poll(ART, 'aaaaaaaa', { after: 0, waitMs: 0 })).cursor;
      await hub.connect(ART, who('bbbbbbbb'));
      await hub.setPresence(ART, 'bbbbbbbb', '', { a: 1 });
      await hub.setPresence(ART, 'bbbbbbbb', '', { a: 2 });
      const { items } = await hub.poll(ART, 'aaaaaaaa', { after: base, waitMs: 0 });
      const markers = items.filter((i) => i.kind === 'peers');
      assert.equal(markers.length, 1, 'three changes, one marker');
      assert.deepEqual((markers[0] as Extract<RoomItem, { kind: 'peers' }>).peers.map((p) => [p.peer, p.presence]), [['aaaaaaaa', {}], ['bbbbbbbb', { a: 2 }]]);
    });

    it('named rooms are isolated from the lobby and from each other; presence is per room', async () => {
      const hub = make({ now: 0 });
      for (const p of ['aaaaaaaa', 'bbbbbbbb', 'cccccccc']) await hub.connect(ART, who(p));
      await hub.join(ART, 'aaaaaaaa', 'game-1');
      await hub.join(ART, 'bbbbbbbb', 'game-1');
      await hub.join(ART, 'cccccccc', 'game-2');
      await hub.emit(ART, 'aaaaaaaa', 'game-1', 'move', 'e4');
      await hub.setPresence(ART, 'aaaaaaaa', 'game-1', { seat: 'white' });
      const heard = async (peer: string) => messages((await hub.poll(ART, peer, { after: 0, waitMs: 0 })).items).filter((m) => m.topic === 'move');
      assert.equal((await heard('bbbbbbbb')).length, 1);
      assert.equal((await heard('cccccccc')).length, 0, 'another room does not hear it');
      assert.deepEqual((await hub.peers(ART, 'aaaaaaaa', '')).find((p) => p.peer === 'aaaaaaaa')?.presence, {}, 'the lobby presence is separate');
      await assert.rejects(hub.emit(ART, 'cccccccc', 'game-1', 'move', 'x'), (e: { code?: string }) => e.code === 'forbidden', 'a peer cannot send to a room it has not joined');
      await hub.leave(ART, 'bbbbbbbb', 'game-1');
      assert.deepEqual((await hub.peers(ART, 'aaaaaaaa', 'game-1')).map((p) => p.peer), ['aaaaaaaa'], 'leaving clears them from the roster');
    });

    it('a peer label belongs to one owner; the same owner may reconnect', async () => {
      const hub = make({ now: 0 });
      await hub.connect(ART, who('aaaaaaaa', 'u_one'));
      await assert.rejects(hub.connect(ART, who('aaaaaaaa', 'u_two')), (e: { code?: string }) => e.code === 'conflict');
      await hub.connect(ART, who('aaaaaaaa', 'u_one'));
      assert.equal(await hub.ownerOf(ART, 'aaaaaaaa'), 'u_one');
      assert.equal(await hub.ownerOf(ART, 'zzzzzzzz'), null);
      assert.equal(await hub.ownerOf('art_other', 'aaaaaaaa'), null, 'rooms are per artifact');
    });

    it('rooms of different artifacts never meet', async () => {
      const hub = make({ now: 0 });
      await hub.connect('art_a', who('aaaaaaaa'));
      await hub.connect('art_b', who('bbbbbbbb'));
      await hub.emit('art_a', 'aaaaaaaa', '', 't', 1);
      assert.equal(messages((await hub.poll('art_b', 'bbbbbbbb', { after: 0, waitMs: 0 })).items).length, 0);
    });

    it('a peer over its budget loses the moment instead of queueing it', async () => {
      const clock = { now: 0 };
      const hub = make(clock, { ratePerSecond: 2, burst: 3 });
      await hub.connect(ART, who('aaaaaaaa'));
      const results: boolean[] = [];
      for (let i = 0; i < 5; i++) results.push(await hub.emit(ART, 'aaaaaaaa', '', 't', i));
      assert.deepEqual(results, [true, true, true, false, false]);
      clock.now += 1000;
      assert.equal(await hub.emit(ART, 'aaaaaaaa', '', 't', 9), true, 'the bucket refills');
      assert.equal(await hub.setPresence(ART, 'aaaaaaaa', '', { a: 1 }), true, 'presence shares the budget');
    });

    it('an idle peer is reaped and the others see it leave; a poll keeps a peer alive', async () => {
      const clock = { now: 0 };
      const hub = make(clock);
      await hub.connect(ART, who('aaaaaaaa'));
      await hub.connect(ART, who('bbbbbbbb'));
      clock.now = 9_000;
      await hub.poll(ART, 'bbbbbbbb', { after: 0, waitMs: 0 });
      clock.now = 12_000;
      assert.deepEqual((await hub.peers(ART, 'bbbbbbbb', '')).map((p) => p.peer), ['bbbbbbbb'], 'a never polled for 12 s, b did 3 s ago');
      await assert.rejects(hub.poll(ART, 'aaaaaaaa', { after: 0, waitMs: 0 }), (e: { code?: string }) => e.code === 'not_found', 'the reaped peer is told to reconnect');
    });

    it('a slow reader does not grow an unbounded inbox: the oldest moments go, the newest stay', async () => {
      const hub = make({ now: 0 }, { inbox: 5, ratePerSecond: 1000, burst: 1000 });
      await hub.connect(ART, who('aaaaaaaa'));
      for (let i = 0; i < 12; i++) await hub.emit(ART, 'aaaaaaaa', '', 't', i);
      const got = messages((await hub.poll(ART, 'aaaaaaaa', { after: 0, waitMs: 0 })).items).map((m) => m.data);
      assert.deepEqual(got, [7, 8, 9, 10, 11]);
    });

    it('caps: peers per room, rooms per peer, rooms per artifact', async () => {
      const hub = make({ now: 0 }, { peersPerRoom: 2, roomsPerPeer: 2, roomsPerArtifact: 3 });
      await hub.connect(ART, who('aaaaaaaa'));
      await hub.connect(ART, who('bbbbbbbb'));
      await assert.rejects(hub.connect(ART, who('cccccccc')), (e: { code?: string }) => e.code === 'resource_exhausted');
      await hub.join(ART, 'aaaaaaaa', 'r1');
      await assert.rejects(hub.join(ART, 'aaaaaaaa', 'r2'), (e: { code?: string }) => e.code === 'resource_exhausted', 'lobby plus r1 is two rooms');
      await hub.join(ART, 'bbbbbbbb', 'r2');
      await assert.rejects(hub.join(ART, 'bbbbbbbb', 'r1'), (e: { code?: string }) => e.code === 'resource_exhausted', 'bbbbbbbb is in the lobby and r2');
    });

    it('a waiting poll is woken by a message instead of sleeping out its wait', async () => {
      const hub = make({ now: 0 });
      await hub.connect(ART, who('aaaaaaaa'));
      await hub.connect(ART, who('bbbbbbbb'));
      const base = (await hub.poll(ART, 'bbbbbbbb', { after: 0, waitMs: 0 })).cursor;
      const started = Date.now();
      const waiting = hub.poll(ART, 'bbbbbbbb', { after: base, waitMs: 5_000 });
      setTimeout(() => void hub.emit(ART, 'aaaaaaaa', '', 'ping', 1), 20);
      const result = await waiting;
      assert.ok(Date.now() - started < 2_000);
      assert.deepEqual(messages(result.items).map((m) => m.topic), ['ping']);
    });
  });
}
