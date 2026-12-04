/**
 * The realtime hub under the `room` capability (ADR 0005 §7). It keeps who is here and moves
 * moments between them. It keeps nothing durable: a restart empties every room, which is the contract
 * ("never stored, never replayed").
 *
 * What the hub does NOT decide: who may send on a topic, how large a payload may be, whether a name is
 * well formed. Those are domain rules enforced by the capability module before the hub is called. What
 * it DOES own is the state that only a hub can hold: membership, presence, per-peer inboxes, idle
 * reaping and the per-peer rate budget (it keeps the clock and the buckets).
 *
 * Delivery is a cursor and a long poll, not a socket, so the reference adapter works behind any host
 * that can hold one HTTP request open for a few seconds. A Durable Object, Redis or Supabase Realtime
 * adapter implements the same six verbs; `crossInstance` says whether two server instances share one
 * room (the in-process adapter does not).
 *
 * `''` names the lobby: the room everyone on the artifact shares. Any other string is a named room.
 */

export interface RoomHubCapabilities {
  /** Do two server instances behind one load balancer see the same rooms? */
  readonly crossInstance: boolean;
}

export interface RoomIdentity {
  /** Opaque label for one open document of the artifact. Minted by the chrome, stable across reconnects. */
  readonly peer: string;
  /** Whose document this is: the principal id. Echo detection (`isMe`) compares it; it is never sent out. */
  readonly owner: string;
  /** The durable id other pages may see, or null when the artifact does not declare `user`. */
  readonly by: string | null;
  readonly guest: boolean;
  readonly kind: 'viewer' | 'agent';
}

/** What the recipient is told about a sender or a peer. `isMe` and `sameTab` are relative to the recipient. */
export interface RoomSender {
  readonly peer: string;
  readonly by: string | null;
  readonly kind: 'viewer' | 'agent';
  readonly guest: boolean;
  readonly isMe: boolean;
  readonly sameTab: boolean;
}

export interface RoomPeerState extends RoomSender {
  readonly presence: Readonly<Record<string, unknown>>;
}

export type RoomItem =
  | { readonly kind: 'message'; readonly seq: number; readonly room: string; readonly topic: string; readonly data: unknown; readonly from: RoomSender }
  /** The room's membership or someone's presence changed; `peers` is the whole room as it is now. */
  | { readonly kind: 'peers'; readonly seq: number; readonly room: string; readonly peers: readonly RoomPeerState[] };

export interface RoomPoll {
  /** Pass it back as `after` to acknowledge everything up to here; a poll that fails is simply repeated. */
  readonly cursor: number;
  readonly items: readonly RoomItem[];
}

export interface RoomHub {
  readonly capabilities: RoomHubCapabilities;
  /**
   * Register a document and put it in the lobby. Idempotent for the same owner (a reconnect re-asserts);
   * a peer label held by someone else is `conflict`. Past the artifact's room or peer caps it throws
   * `resource_exhausted`.
   */
  connect(artifactId: string, identity: RoomIdentity): Promise<void>;
  /** Join a named room (opening it if empty). Joining a room already in is a no-op. `resource_exhausted` past a cap. */
  join(artifactId: string, peer: string, room: string): Promise<void>;
  /** Leave a named room; presence there is cleared and the others see it. The lobby is left only by `disconnect`. */
  leave(artifactId: string, peer: string, room: string): Promise<void>;
  /** Leave everything. Idempotent. */
  disconnect(artifactId: string, peer: string): Promise<void>;
  /**
   * Deliver to everyone in the room, the sender included. False when the peer is over its budget and the
   * moment was dropped (never queued). Throws `not_found` for an unknown peer and `invalid` for a room
   * the peer is not in.
   */
  emit(artifactId: string, peer: string, room: string, topic: string, data: unknown): Promise<boolean>;
  /** Replace the peer's whole presence object in one room. False when over budget (the caller re-sends). */
  setPresence(artifactId: string, peer: string, room: string, presence: Readonly<Record<string, unknown>>): Promise<boolean>;
  /** Who is in a room now, as `peer` sees them. */
  peers(artifactId: string, peer: string, room: string): Promise<readonly RoomPeerState[]>;
  /**
   * Everything newer than `after`, waiting up to `waitMs` when there is nothing yet. A poll also tells the
   * hub the document is alive: a peer that does not poll within the idle window is reaped and the others
   * see it leave. `not_found` means the hub no longer knows this peer (reaped or restarted): reconnect.
   */
  poll(artifactId: string, peer: string, options: { readonly after: number; readonly waitMs: number; readonly signal?: AbortSignal }): Promise<RoomPoll>;
  /** Whose document a peer label is, or null when unknown. The module checks it before every call. */
  ownerOf(artifactId: string, peer: string): Promise<string | null>;
}
