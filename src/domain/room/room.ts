/**
 * `room`: the rules that hold wherever the hub runs (ADR 0005 §7).
 *
 * The room is everyone viewing an artifact RIGHT NOW. Two arms: moments on topics (never stored, never
 * replayed) and presence (one object per peer, cleared when the peer leaves). Everything a page may
 * not be trusted with is decided here and enforced server-side: who may send on which topic, how big
 * a payload may be, how fast a peer may talk. A page-side copy of any of this is a courtesy that saves
 * a round trip; it is never the check.
 *
 * Pure: no clock, no I/O. Time is always passed in.
 */

import { invalid } from '../errors.ts';
import type { Level } from '../level/level.ts';

/** `^[a-z][a-z0-9_.-]{0,47}$`, colon-free so no viewer can forge a platform kind (which carry a colon). */
export const TOPIC_PATTERN = /^[a-z][a-z0-9_.-]{0,47}$/;
/** `^[a-z0-9][a-z0-9_.-]{0,47}$`: a name a page picks ("game-7"). Not secret. */
export const ROOM_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,47}$/;
/** Peer labels are minted by the chrome; the grammar keeps them opaque and inert. */
export const PEER_PATTERN = /^[a-z0-9]{8,32}$/;

export const ROOM_LIMITS = {
  /** `data` of an emit, UTF-8 bytes of its JSON text. */
  emitBytes: 4096,
  /** A peer's merged presence object, UTF-8 bytes of its JSON text. */
  presenceBytes: 4096,
  /** Nesting depth of any payload, counting the object itself. */
  depth: 8,
  /** Keys per object and entries per array. */
  breadth: 64,
  /** Longest key. */
  keyLength: 64,
  /** Topics a declaration may open to a lower level. */
  openTopics: 16,
  /** Rooms one page may be in at once: the lobby is one of them, named rooms are the rest. */
  roomsPerPeer: 16,
  /** Peers in one room. Past it a join is `limit_reached`. */
  peersPerRoom: 256,
  /** Rooms (lobby included) one artifact may hold at once. */
  roomsPerArtifact: 128,
  /** Undelivered messages kept for a slow peer before the oldest is dropped. */
  inbox: 256,
  /** Emits plus presence updates per second, with a burst: the contract's "about 40 a second (burst 80)". */
  ratePerSecond: 40,
  burst: 80,
} as const;

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function validateTopic(topic: unknown): string {
  if (typeof topic !== 'string' || !TOPIC_PATTERN.test(topic)) {
    throw invalid('A topic is 1-48 characters of a-z 0-9 _ . - starting with a letter, with no colon', { topic: typeof topic === 'string' ? topic.slice(0, 80) : typeof topic });
  }
  return topic;
}

export function validateRoomName(name: unknown): string {
  if (typeof name !== 'string' || !ROOM_NAME_PATTERN.test(name)) {
    throw invalid('A room name is 1-48 characters of a-z 0-9 _ . - starting with a letter or digit', { name: typeof name === 'string' ? name.slice(0, 80) : typeof name });
  }
  return name;
}

export function validatePeer(peer: unknown): string {
  if (typeof peer !== 'string' || !PEER_PATTERN.test(peer)) throw invalid('A peer label is 8-32 characters of a-z 0-9');
  return peer;
}

/**
 * Plain JSON, within bounds, with keys that cannot reach a prototype. Returns the value untouched when
 * it passes, so the caller stores what it validated and nothing else. Rejects (`invalid`) rather than
 * coercing: a Date, a Map or an `undefined` member is a page bug the page should hear about.
 */
export function validateJson(value: unknown, maxBytes: number, what: string): Json {
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): void => {
    if (depth > ROOM_LIMITS.depth) throw invalid(`${what} is nested more than ${ROOM_LIMITS.depth} deep`);
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw invalid(`${what} holds a number that is not finite`);
      return;
    }
    if (typeof v !== 'object') throw invalid(`${what} must be plain JSON (found ${typeof v})`);
    if (seen.has(v)) throw invalid(`${what} is not a tree (a value appears inside itself)`);
    seen.add(v);
    if (Array.isArray(v)) {
      if (v.length > ROOM_LIMITS.breadth) throw invalid(`${what} holds an array of more than ${ROOM_LIMITS.breadth} entries`);
      for (const item of v) walk(item, depth + 1);
    } else {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw invalid(`${what} must be plain JSON objects (found a ${(v as object).constructor?.name ?? 'class instance'})`);
      const keys = Object.keys(v);
      if (keys.length > ROOM_LIMITS.breadth) throw invalid(`${what} holds an object of more than ${ROOM_LIMITS.breadth} keys`);
      for (const key of keys) {
        if (key.length > ROOM_LIMITS.keyLength || FORBIDDEN_KEYS.has(key) || key in Object.prototype) throw invalid(`${what} has a key that is not allowed`);
        walk((v as Record<string, unknown>)[key], depth + 1);
      }
    }
    seen.delete(v);
  };
  walk(value, 1);
  const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
  if (bytes > maxBytes) throw invalid(`${what} is ${bytes} bytes; the limit is ${maxBytes}`, { limit: maxBytes });
  return value as Json;
}

/** The merged presence object a peer wants shared. Top-level keys are identifiers, as in the contract. */
export function validatePresence(fields: unknown): Record<string, Json> {
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) throw invalid('presence is an object of fields');
  for (const key of Object.keys(fields)) {
    if (!IDENTIFIER.test(key) || key.length > ROOM_LIMITS.keyLength) throw invalid(`presence key "${key.slice(0, 40)}" must be a plain identifier`);
  }
  return validateJson(fields, ROOM_LIMITS.presenceBytes, 'presence') as Record<string, Json>;
}

/* ── the declaration ──────────────────────────────────────────────────── */

export type TopicLevel = Extract<Level, 'interact' | 'admin'>;
export interface RoomConfig {
  /** Exact-match topics opened below the default. A topic not listed stays admin-only. */
  readonly topics?: Readonly<Record<string, TopicLevel>>;
}

/**
 * `capabilities: { room: { topics: { reaction: "interact" } } }`. A topic can be opened to `interact`
 * and never to `view`: a viewer RECEIVES everything but sends nothing, which is the whole of their
 * level. Refusing `view` at publish tells the author, instead of a control that silently never works.
 */
export function validateRoomConfig(config: unknown): Record<string, unknown> {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw invalid('capabilities.room is an object (use {} for the defaults)');
  for (const key of Object.keys(config)) {
    if (key !== 'topics') throw invalid(`capabilities.room has an unknown option "${key}". Options: topics.`);
  }
  const topics = (config as { topics?: unknown }).topics;
  if (topics === undefined) return {};
  if (typeof topics !== 'object' || topics === null || Array.isArray(topics)) throw invalid('capabilities.room.topics maps a topic to "interact" or "admin"');
  const entries = Object.entries(topics);
  if (entries.length > ROOM_LIMITS.openTopics) throw invalid(`capabilities.room.topics lists at most ${ROOM_LIMITS.openTopics} topics`);
  const out: Record<string, TopicLevel> = {};
  for (const [topic, level] of entries) {
    validateTopic(topic);
    if (level === 'view') throw invalid(`capabilities.room.topics.${topic}: a topic can be opened to "interact", never to "view" (viewers receive; they do not send)`);
    if (level !== 'interact' && level !== 'admin') throw invalid(`capabilities.room.topics.${topic} is "interact" or "admin"`);
    out[topic] = level;
  }
  return { topics: out };
}

/** The lowest level that may SEND on `topic` for this declaration. */
export function topicLevel(config: Record<string, unknown> | undefined, topic: string): Level {
  const topics = (config?.topics ?? {}) as Record<string, TopicLevel>;
  return Object.hasOwn(topics, topic) ? (topics[topic] as TopicLevel) : 'admin';
}

/* ── rate ─────────────────────────────────────────────────────────────── */

/**
 * A token bucket. Emits and presence share one per peer, so a page cannot dodge the budget by
 * switching arm. `take` says whether there was a token, and never goes negative: a peer that is over
 * budget loses the message, it does not queue behind it (the contract: "Past it emits drop").
 */
export class TokenBucket {
  #tokens: number;
  #at: number;
  readonly #rate: number;
  readonly #burst: number;

  constructor(nowMs: number, ratePerSecond: number = ROOM_LIMITS.ratePerSecond, burst: number = ROOM_LIMITS.burst) {
    this.#rate = ratePerSecond;
    this.#burst = burst;
    this.#tokens = burst;
    this.#at = nowMs;
  }

  take(nowMs: number, cost = 1): boolean {
    const elapsed = Math.max(0, nowMs - this.#at);
    this.#at = nowMs;
    this.#tokens = Math.min(this.#burst, this.#tokens + (elapsed / 1000) * this.#rate);
    if (this.#tokens < cost) return false;
    this.#tokens -= cost;
    return true;
  }
}
