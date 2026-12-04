/**
 * `claude.use("room")` in the page (ADR 0005 §7).
 *
 * The page holds the parts a page can be trusted with: its own merged presence, listeners, and the
 * frozen snapshots it hands to render code. Everything that decides access (who may send on a topic,
 * payload and rate limits, which peer is whose) is enforced by the server; the checks here save a round
 * trip and give the contract's `invalid_argument` synchronously-as-a-rejection, nothing more.
 *
 * One subscription feeds the lobby and every named room: the chrome long-polls the hub and pushes
 * `{type:'item'}` and `{type:'connection'}` events, so a page costs one of its 64 subscriptions however
 * many rooms it joins. Reconnecting, re-joining and re-asserting presence happen in the chrome
 * provider; the page only sees `connected` flip and rosters arrive again.
 *
 * Not served: `sendToClaudeSession` (there is no Claude session behind this view) rejects
 * `claude_unavailable`, and `canSendToClaudeSession()` answers "off", both as the contract defines.
 */

import { ROOM_LIMITS, validateJson, validateRoomName, validateTopic, type Json } from '../../domain/room/room.ts';
import { DomainError } from '../../domain/errors.ts';
import type { CapBridge } from '../cap-bridge.ts';

type ErrorCode =
  | 'invalid_argument' | 'not_permitted' | 'limit_reached' | 'upstream_error' | 'claude_unavailable' | 'rate_limited' | 'revoked'
  | 'not_granted' | 'capability_disabled' | 'capability_removed' | 'transform_error';
interface RoomError { code: ErrorCode; message: string }
type OnError = (e: RoomError) => void;

const TERMINAL = new Set<string>(['revoked', 'not_granted', 'capability_disabled', 'capability_removed', 'transform_error']);
const KNOWN = new Set<string>(['invalid_argument', 'not_permitted', 'limit_reached', 'upstream_error', 'claude_unavailable', 'rate_limited', ...TERMINAL]);

const err = (code: ErrorCode, message: string): RoomError => ({ code, message });

/** Anything the contract does not name is `upstream_error`, as it says. */
function toRoomError(error: unknown): RoomError {
  const e = error as { code?: unknown; message?: unknown } | null;
  const message = typeof e?.message === 'string' ? e.message : 'The room call failed';
  if (error instanceof DomainError || e?.code === 'invalid') return err('invalid_argument', message);
  const code = typeof e?.code === 'string' ? e.code : '';
  return err((KNOWN.has(code) ? code : 'upstream_error') as ErrorCode, message);
}

interface WireSender { peer: string; by: string | null; kind: 'viewer' | 'agent'; guest: boolean; isMe: boolean; sameTab: boolean }
interface WirePeer extends WireSender { presence: Record<string, Json> }

export interface Peer {
  readonly peer: string; readonly by: string | null; readonly isMe: boolean; readonly sameTab: boolean; readonly kind: 'viewer' | 'agent'; readonly guest: boolean;
  readonly presence: Readonly<Record<string, Json>>; readonly updatedAt: number;
}

export interface RoomNamespaceEnv {
  /** Ms clock for `updatedAt`. Default `Date.now`. */
  readonly now?: () => number;
  /** Schedules the once-per-frame `onPeers` delivery. Default `requestAnimationFrame`, else a 16 ms timer. */
  readonly frame?: (fn: () => void) => void;
}

const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

export function createRoomNamespace(bridge: CapBridge, env: RoomNamespaceEnv = {}) {
  const now = env.now ?? (() => Date.now());
  const frame = env.frame ?? ((fn: () => void) => (typeof globalThis.requestAnimationFrame === 'function' ? void globalThis.requestAnimationFrame(() => fn()) : void setTimeout(fn, 16)));

  let connected = false;
  let terminal: RoomError | null = null;
  let me: string | null = null;
  const conn = new Set<{ handler: (c: boolean) => void; onError?: OnError | undefined }>();
  const cores = new Map<string, Core>();

  const notifyConn = (handlers: Iterable<{ handler: (c: boolean) => void }> = conn): void => {
    for (const h of [...handlers]) try { h.handler(connected); } catch (e) { reportError(e); }
  };
  const reportError = (e: unknown): void => { try { globalThis.reportError?.(e); } catch { /* nothing to do */ } };

  /* ── one room's page-side state ─────────────────────────────────────── */

  class Core {
    readonly name: string;
    left = false;
    presence: Record<string, Json> = {};
    topics = new Map<string, Set<{ handler: (m: unknown) => void; onError?: OnError | undefined }>>();
    peerHandlers = new Set<{ handler: (c: unknown) => void; onError?: OnError | undefined; last: readonly Peer[]; pending: boolean }>();
    wire: WirePeer[] = [];
    snapshot: readonly Peer[] = Object.freeze([]);
    objects = new Map<string, { sig: string; peer: Peer }>();
    sending: ReturnType<typeof setTimeout> | undefined;
    ended: RoomError | null = null;
    flushNow: (() => void) | undefined;

    constructor(name: string) {
      this.name = name;
    }

    /** Rebuild `snapshot` from the last roster and local presence, reusing unchanged peer objects. */
    rebuild(): void {
      const next: Peer[] = [];
      const seen = new Set<string>();
      for (const w of this.wire) {
        const own = w.isMe && w.sameTab;
        const presence = own ? this.presence : w.presence;
        const sig = JSON.stringify([presence, w.by, w.kind, w.guest, w.isMe, w.sameTab]);
        seen.add(w.peer);
        const prior = this.objects.get(w.peer);
        if (prior && prior.sig === sig) {
          next.push(prior.peer);
          continue;
        }
        const peer: Peer = Object.freeze({ peer: w.peer, by: w.by, isMe: w.isMe, sameTab: w.sameTab, kind: w.kind, guest: w.guest, presence: deepFreeze(structuredClone(presence)), updatedAt: now() });
        this.objects.set(w.peer, { sig, peer });
        next.push(peer);
      }
      for (const id of [...this.objects.keys()]) if (!seen.has(id)) this.objects.delete(id);
      const same = next.length === this.snapshot.length && next.every((p, i) => p === this.snapshot[i]);
      if (!same) {
        this.snapshot = Object.freeze(next);
        for (const h of this.peerHandlers) this.schedule(h);
      }
    }

    schedule(h: { pending: boolean }): void {
      if (h.pending) return;
      h.pending = true;
      frame(() => this.deliver(h as never));
    }

    deliver(h: { handler: (c: unknown) => void; last: readonly Peer[]; pending: boolean }): void {
      h.pending = false;
      if (!this.peerHandlers.has(h as never) || this.left) return;
      const old = h.last;
      const snap = this.snapshot;
      const joined = snap.filter((p) => !old.some((o) => o.peer === p.peer));
      const left = old.filter((o) => !snap.some((p) => p.peer === o.peer));
      const updated = snap.filter((p) => old.some((o) => o.peer === p.peer && o !== p));
      if (joined.length === 0 && left.length === 0 && updated.length === 0) return;
      h.last = snap;
      try { h.handler(Object.freeze({ peers: snap, joined: Object.freeze(joined), left: Object.freeze(left), updated: Object.freeze(updated) })); } catch (e) { reportError(e); }
    }

    dispatch(msg: { topic: string; data: unknown; from: WireSender }): void {
      const set = this.topics.get(msg.topic);
      if (!set || this.left) return;
      const out = Object.freeze({ topic: msg.topic, ...(msg.data === undefined ? {} : { data: deepFreeze(msg.data) }), peer: msg.from.peer, by: msg.from.by, isMe: msg.from.isMe, sameTab: msg.from.sameTab, kind: msg.from.kind, guest: msg.from.guest });
      for (const l of [...set]) try { l.handler(out); } catch (e) { reportError(e); }
    }

    end(error: RoomError): void {
      if (this.ended) return;
      this.ended = error;
      const once = new Set<OnError>();
      for (const set of this.topics.values()) for (const l of set) if (l.onError) once.add(l.onError);
      for (const h of this.peerHandlers) if (h.onError) once.add(h.onError);
      this.topics.clear();
      this.peerHandlers.clear();
      for (const f of once) try { f(error); } catch (e) { reportError(e); }
    }
  }

  const coreOf = (name: string): Core => {
    let c = cores.get(name);
    if (!c) cores.set(name, (c = new Core(name)));
    return c;
  };
  const lobby = coreOf('');

  /* ── the stream from the chrome ─────────────────────────────────────── */

  const goTerminal = (error: RoomError): void => {
    if (terminal) return;
    terminal = error;
    connected = false;
    for (const c of cores.values()) {
      c.end(error);
      c.wire = c.wire.filter((w) => w.isMe && w.sameTab);
      c.rebuild();
    }
    const handlers = [...conn];
    conn.clear();
    notifyConn(handlers);
    for (const h of handlers) try { h.onError?.(error); } catch (e) { reportError(e); }
  };

  bridge.subscribe('room', 'stream', {}, {
    data: (value) => {
      const event = value as { type?: string; connected?: boolean; peer?: string; item?: { kind: string; room: string; topic?: string; data?: unknown; from?: WireSender; peers?: WirePeer[] } };
      if (event.type === 'connection') {
        if (typeof event.peer === 'string') me = event.peer;
        if (connected !== (event.connected === true)) {
          connected = event.connected === true;
          // A reconnect is a new inbox on the hub: presence is re-asserted from what the page holds.
          if (connected) for (const c of cores.values()) if (Object.keys(c.presence).length > 0) c.flushNow?.();
          notifyConn();
        }
      } else if (event.type === 'item' && event.item) {
        const core = cores.get(event.item.room);
        if (!core) return;
        if (event.item.kind === 'message' && typeof event.item.topic === 'string' && event.item.from) core.dispatch({ topic: event.item.topic, data: event.item.data, from: event.item.from });
        else if (event.item.kind === 'peers' && Array.isArray(event.item.peers)) {
          core.wire = event.item.peers;
          core.rebuild();
        }
      }
    },
    error: (e) => goTerminal(toRoomError(e)),
  });

  /* ── the calls, for the lobby and for a named room ──────────────────── */

  const reject = (e: RoomError): Promise<never> => Promise.reject(e);

  function api(core: Core) {
    const room = core.name;
    const dead = (): RoomError | null => (core.left ? err('invalid_argument', `This room (${room}) was left; join the name again`) : terminal);

    const call = async (op: string, args: Record<string, unknown>): Promise<unknown> => {
      try {
        return await bridge.call('room', op, { room, ...args });
      } catch (error) {
        const e = toRoomError(error);
        if (TERMINAL.has(e.code)) goTerminal(e);
        throw e;
      }
    };

    const flush = (): void => {
      core.sending = undefined;
      if (core.left || terminal) return;
      void call('presence', { fields: core.presence }).catch(() => undefined);
    };

    core.flushNow = flush;

    return {
      emit(topic: string, data?: unknown): Promise<void> {
        const gone = dead();
        if (gone) return reject(gone);
        try {
          validateTopic(topic);
          if (data !== undefined) validateJson(data, ROOM_LIMITS.emitBytes, 'data');
          if (data !== undefined && JSON.stringify(data) === undefined) throw new Error('data must be plain JSON');
        } catch (e) {
          return reject(err('invalid_argument', (e as Error).message));
        }
        // Disconnected: the moment is DROPPED, never queued, and the call still resolves.
        if (!connected) return Promise.resolve();
        return call('emit', { topic, ...(data === undefined ? {} : { data }) }).then(() => undefined);
      },

      on(topic: string, handler: (m: never) => void, onError?: OnError): () => void {
        if (typeof handler !== 'function') throw new TypeError('on(topic, handler): handler must be a function');
        const listener = { handler: handler as (m: unknown) => void, onError };
        let active = true;
        const stop = () => {
          if (!active) return;
          active = false;
          core.topics.get(topic)?.delete(listener);
        };
        try { validateTopic(topic); } catch (e) {
          queueMicrotask(() => { if (active) { active = false; try { onError?.(err('invalid_argument', (e as Error).message)); } catch (x) { reportError(x); } } });
          return stop;
        }
        const gone = dead();
        if (gone) {
          queueMicrotask(() => { if (active) { active = false; try { onError?.(gone); } catch (x) { reportError(x); } } });
          return stop;
        }
        let set = core.topics.get(topic);
        if (!set) core.topics.set(topic, (set = new Set()));
        set.add(listener);
        return stop;
      },

      presence(patch: Record<string, unknown>): Promise<void> {
        const gone = dead();
        if (gone) return reject(gone);
        if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return reject(err('invalid_argument', 'presence(patch) takes an object of fields'));
        const merged: Record<string, Json> = { ...core.presence };
        for (const [k, v] of Object.entries(patch)) {
          if (v === null) delete merged[k];
          else merged[k] = v as Json;
        }
        try {
          // The merged object, not the patch, must fit; a patch that would exceed it is not applied.
          const checked = JSON.parse(JSON.stringify(merged)) as Record<string, Json>;
          if (Object.keys(checked).length !== Object.keys(merged).length) throw new Error('presence holds a value that is not plain JSON');
          validateJson(merged, ROOM_LIMITS.presenceBytes, 'presence');
          for (const k of Object.keys(merged)) if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k)) throw new Error(`presence key "${k.slice(0, 40)}" must be a plain identifier`);
        } catch (e) {
          return reject(err('invalid_argument', (e as Error).message));
        }
        core.presence = merged;
        // Applied locally at once, so a cursor moves without a round trip; sent coalesced, whole, ~30 a second.
        const mine = core.wire.find((w) => w.isMe && w.sameTab);
        if (mine || me) {
          if (!mine && me) core.wire = [...core.wire, { peer: me, by: null, kind: 'viewer', guest: false, isMe: true, sameTab: true, presence: {} }];
          core.rebuild();
        }
        if (connected && core.sending === undefined) core.sending = setTimeout(flush, 33);
        return Promise.resolve();
      },

      peers: (): readonly Peer[] => core.snapshot,

      onPeers(handler: (c: never) => void, onError?: OnError): () => void {
        if (typeof handler !== 'function') throw new TypeError('onPeers(handler): handler must be a function');
        const h = { handler: handler as (c: unknown) => void, onError, last: [] as readonly Peer[], pending: false };
        const gone = dead();
        if (gone) {
          queueMicrotask(() => { try { onError?.(gone); } catch (x) { reportError(x); } });
          return () => undefined;
        }
        core.peerHandlers.add(h);
        queueMicrotask(() => { if (core.peerHandlers.has(h) && core.snapshot.length > 0) core.schedule(h); });
        return () => void core.peerHandlers.delete(h);
      },

      connected: (): boolean => connected && !core.left,

      onConnection(handler: (c: boolean) => void, onError?: OnError): () => void {
        if (typeof handler !== 'function') throw new TypeError('onConnection(handler): handler must be a function');
        const h = { handler, onError };
        if (terminal) {
          const t = terminal;
          queueMicrotask(() => { try { onError?.(t); } catch (x) { reportError(x); } });
          return () => undefined;
        }
        conn.add(h);
        queueMicrotask(() => { if (conn.has(h)) notifyConn([h]); });
        return () => void conn.delete(h);
      },
    };
  }

  const lobbyApi = api(lobby);
  const joined = new Map<string, Promise<unknown>>();

  const join = (name: string): Promise<unknown> => {
    try {
      validateRoomName(name);
    } catch (e) {
      return reject(err('invalid_argument', (e as Error).message));
    }
    if (terminal) return reject(terminal);
    const existing = joined.get(name);
    if (existing) return existing;
    const core = coreOf(name);
    core.left = false;
    core.ended = null;
    const named = api(core);
    const pending = bridge.call('room', 'join', { room: name }).then(
      () => {
        const handle = Object.freeze({
          name,
          emit: named.emit, on: named.on, presence: named.presence, peers: named.peers, onPeers: named.onPeers,
          connected: named.connected, onConnection: named.onConnection,
          leave: async (): Promise<void> => {
            if (core.left) return;
            core.left = true;
            core.topics.clear();
            core.peerHandlers.clear();
            joined.delete(name);
            cores.delete(name);
            await bridge.call('room', 'leave', { room: name }).catch(() => undefined);
          },
        });
        return handle;
      },
      (error: unknown) => {
        joined.delete(name);
        cores.delete(name);
        const e = toRoomError(error);
        if (TERMINAL.has(e.code)) goTerminal(e);
        throw e;
      },
    );
    joined.set(name, pending);
    return pending;
  };

  return Object.freeze({
    ...lobbyApi,
    join: join as (name: string) => Promise<never>,
    sendToClaudeSession: (async () => { throw err('claude_unavailable', 'There is no Claude session behind this view'); }) as (data: unknown, options?: unknown) => Promise<never>,
    canSendToClaudeSession: async (): Promise<'off'> => 'off',
  });
}
