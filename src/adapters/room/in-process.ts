/**
 * The reference `RoomHub`: all state in this process's memory, delivery by cursor and long poll.
 *
 * Why a long poll and not SSE or a socket: it rides the same `POST …/cap/room` the other capabilities
 * use, so it works behind every host that can hold one request open for a few seconds (a Node server,
 * a container, a Worker with a Durable Object in front) with no new route and no streaming response
 * type. Latency is one round trip after a send, not a poll interval, because a waiting poll is woken
 * the moment something lands in its inbox.
 *
 * What it cannot do, stated so nobody finds out in production: two server instances do not share rooms
 * (`crossInstance: false`), and a restart empties every room. A deployment behind a load balancer needs
 * a hub that does share (a Durable Object per artifact, Redis, Supabase Realtime) behind the same port.
 *
 * Idle reaping is lazy: any call sweeps peers that have not polled for `idleMs`, at most once a second,
 * so there is no timer to leak and a test can drive the clock.
 */

import { conflict, forbidden, invalid, notFound, resourceExhausted } from '../../domain/errors.ts';
import { ROOM_LIMITS, TokenBucket } from '../../domain/room/room.ts';
import type { RoomHub, RoomIdentity, RoomItem, RoomPeerState, RoomPoll, RoomSender } from '../../ports/index.ts';

export interface InProcessRoomHubOptions {
  /** Milliseconds. Injected so tests drive time. Default: the wall clock. */
  readonly now?: () => number;
  /** A peer that has not polled for this long is gone. Default 45 s (a poll holds for at most ~25 s). */
  readonly idleMs?: number;
  /** Override the contract's limits (tests, small deployments). */
  readonly limits?: Partial<{ peersPerRoom: number; roomsPerArtifact: number; roomsPerPeer: number; inbox: number; ratePerSecond: number; burst: number }>;
}

type Entry =
  | { kind: 'message'; seq: number; room: string; topic: string; data: unknown; from: RoomIdentity }
  | { kind: 'peers'; seq: number; room: string };

type NewEntry = Omit<Extract<Entry, { kind: 'message' }>, 'seq'> | Omit<Extract<Entry, { kind: 'peers' }>, 'seq'>;

interface Member {
  identity: RoomIdentity;
  /** room -> that room's presence for this peer. Presence is per room. */
  rooms: Map<string, Record<string, unknown>>;
  inbox: Entry[];
  seq: number;
  waiters: Set<() => void>;
  bucket: TokenBucket;
  lastSeen: number;
}

interface ArtifactRooms {
  members: Map<string, Member>;
  /** room -> peers in it. A room with nobody in it does not exist. */
  rooms: Map<string, Set<string>>;
}

const LOBBY = '';

export function createInProcessRoomHub(options: InProcessRoomHubOptions = {}): RoomHub {
  const now = options.now ?? (() => Date.now());
  const idleMs = options.idleMs ?? 45_000;
  const limits = { ...ROOM_LIMITS, ...options.limits };
  const artifacts = new Map<string, ArtifactRooms>();
  let swept = 0;

  const wake = (member: Member): void => {
    for (const w of [...member.waiters]) w();
  };

  const push = (member: Member, entry: NewEntry): void => {
    const e = { ...entry, seq: ++member.seq } as Entry;
    // A peers marker per room is coalesced: the snapshot is resolved at read time, so an older marker for
    // the same room carries no information the newer one lacks.
    if (e.kind === 'peers') member.inbox = member.inbox.filter((x) => !(x.kind === 'peers' && x.room === e.room));
    member.inbox.push(e);
    // A peer that never polls does not get an unbounded queue: drop the oldest moment, keep the markers.
    let messages = member.inbox.reduce((n, x) => n + (x.kind === 'message' ? 1 : 0), 0);
    if (messages > limits.inbox) {
      member.inbox = member.inbox.filter((x) => {
        if (x.kind !== 'message' || messages <= limits.inbox) return true;
        messages -= 1;
        return false;
      });
    }
    wake(member);
  };

  const markRoom = (a: ArtifactRooms, room: string): void => {
    for (const peer of a.rooms.get(room) ?? []) {
      const m = a.members.get(peer);
      if (m) push(m, { kind: 'peers', room });
    }
  };

  const drop = (a: ArtifactRooms, member: Member): void => {
    a.members.delete(member.identity.peer);
    for (const room of member.rooms.keys()) {
      const set = a.rooms.get(room);
      set?.delete(member.identity.peer);
      if (set && set.size === 0) a.rooms.delete(room);
      else markRoom(a, room);
    }
    member.rooms.clear();
    wake(member);
  };

  const sweep = (): void => {
    const t = now();
    if (t - swept < 1000) return;
    swept = t;
    for (const [id, a] of artifacts) {
      for (const member of [...a.members.values()]) if (t - member.lastSeen > idleMs) drop(a, member);
      if (a.members.size === 0) artifacts.delete(id);
    }
  };

  const member = (artifactId: string, peer: string): { a: ArtifactRooms; m: Member } => {
    sweep();
    const a = artifacts.get(artifactId);
    const m = a?.members.get(peer);
    if (!a || !m) throw notFound('This peer is not connected (it may have been idle too long); connect again', { peer });
    return { a, m };
  };

  const sender = (from: RoomIdentity, to: RoomIdentity): RoomSender => ({
    peer: from.peer,
    by: from.by,
    kind: from.kind,
    guest: from.guest,
    isMe: from.owner === to.owner && from.kind === 'viewer' && to.kind === 'viewer',
    sameTab: from.peer === to.peer,
  });

  const roster = (a: ArtifactRooms, room: string, viewer: Member): RoomPeerState[] => {
    const out: RoomPeerState[] = [];
    for (const peer of a.rooms.get(room) ?? []) {
      const m = a.members.get(peer);
      if (m) out.push({ ...sender(m.identity, viewer.identity), presence: m.rooms.get(room) ?? {} });
    }
    return out;
  };

  const joinRoom = (a: ArtifactRooms, m: Member, room: string): void => {
    if (m.rooms.has(room)) return;
    if (m.rooms.size >= limits.roomsPerPeer) throw resourceExhausted(`A page may be in at most ${limits.roomsPerPeer} rooms at once`, { limit: limits.roomsPerPeer });
    const existing = a.rooms.get(room);
    if (!existing && a.rooms.size >= limits.roomsPerArtifact) throw resourceExhausted('This artifact has as many rooms open as it may hold', { limit: limits.roomsPerArtifact });
    if (existing && existing.size >= limits.peersPerRoom) throw resourceExhausted(`A room holds at most ${limits.peersPerRoom} peers`, { limit: limits.peersPerRoom });
    const set = existing ?? new Set<string>();
    set.add(m.identity.peer);
    a.rooms.set(room, set);
    m.rooms.set(room, {});
    markRoom(a, room);
  };

  return {
    capabilities: { crossInstance: false },

    async connect(artifactId, identity) {
      sweep();
      let a = artifacts.get(artifactId);
      if (!a) artifacts.set(artifactId, (a = { members: new Map(), rooms: new Map() }));
      const existing = a.members.get(identity.peer);
      if (existing) {
        if (existing.identity.owner !== identity.owner) throw conflict('That peer label belongs to someone else', { peer: identity.peer });
        existing.identity = identity;
        existing.lastSeen = now();
        return;
      }
      const m: Member = { identity, rooms: new Map(), inbox: [], seq: 0, waiters: new Set(), bucket: new TokenBucket(now(), limits.ratePerSecond, limits.burst), lastSeen: now() };
      a.members.set(identity.peer, m);
      try {
        joinRoom(a, m, LOBBY);
      } catch (error) {
        a.members.delete(identity.peer);
        throw error;
      }
    },

    async join(artifactId, peer, room) {
      const { a, m } = member(artifactId, peer);
      joinRoom(a, m, room);
    },

    async leave(artifactId, peer, room) {
      if (room === LOBBY) throw invalid('The lobby is left by disconnecting');
      const { a, m } = member(artifactId, peer);
      if (!m.rooms.delete(room)) return;
      const set = a.rooms.get(room);
      set?.delete(peer);
      if (set && set.size === 0) a.rooms.delete(room);
      else markRoom(a, room);
      // The leaver learns it left too, so its own roster for that room settles.
    },

    async disconnect(artifactId, peer) {
      const a = artifacts.get(artifactId);
      const m = a?.members.get(peer);
      if (a && m) drop(a, m);
      if (a && a.members.size === 0) artifacts.delete(artifactId);
    },

    async emit(artifactId, peer, room, topic, data) {
      const { a, m } = member(artifactId, peer);
      if (!m.rooms.has(room)) throw forbidden('This peer has not joined that room', { room });
      if (!m.bucket.take(now())) return false;
      for (const other of a.rooms.get(room) ?? []) {
        const target = a.members.get(other);
        if (target) push(target, { kind: 'message', room, topic, data: structuredClone(data), from: m.identity });
      }
      return true;
    },

    async setPresence(artifactId, peer, room, presence) {
      const { a, m } = member(artifactId, peer);
      if (!m.rooms.has(room)) throw forbidden('This peer has not joined that room', { room });
      if (!m.bucket.take(now())) return false;
      const next = structuredClone(presence) as Record<string, unknown>;
      if (JSON.stringify(m.rooms.get(room)) === JSON.stringify(next)) return true;
      m.rooms.set(room, next);
      markRoom(a, room);
      return true;
    },

    async peers(artifactId, peer, room) {
      const { a, m } = member(artifactId, peer);
      if (!m.rooms.has(room)) throw forbidden('This peer has not joined that room', { room });
      return roster(a, room, m);
    },

    async poll(artifactId, peer, { after, waitMs, signal }): Promise<RoomPoll> {
      const { a, m } = member(artifactId, peer);
      m.lastSeen = now();
      m.inbox = m.inbox.filter((e) => e.seq > after);

      if (m.inbox.length === 0 && waitMs > 0 && !signal?.aborted) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            m.waiters.delete(done);
            signal?.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, waitMs);
          m.waiters.add(done);
          signal?.addEventListener('abort', done, { once: true });
        });
        m.lastSeen = now();
      }

      // The peer may have been reaped or disconnected while we waited.
      if (a.members.get(peer) !== m) throw notFound('This peer is no longer connected; connect again', { peer });

      const items: RoomItem[] = m.inbox.map((e): RoomItem =>
        e.kind === 'message'
          ? { kind: 'message', seq: e.seq, room: e.room, topic: e.topic, data: e.data, from: sender(e.from, m.identity) }
          : { kind: 'peers', seq: e.seq, room: e.room, peers: roster(a, e.room, m) },
      );
      return { cursor: m.inbox.length > 0 ? (m.inbox[m.inbox.length - 1] as Entry).seq : after, items };
    },

    async ownerOf(artifactId, peer) {
      sweep();
      return artifacts.get(artifactId)?.members.get(peer)?.identity.owner ?? null;
    },
  };
}
