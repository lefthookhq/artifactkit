/**
 * Ports: every capability the core needs from the outside world, and nothing more. Adapters
 * implement these; the domain and the use cases import only from here.
 *
 * `StoreCapabilities` is the contract's honest half. Implementations differ — a local filesystem
 * write is atomic-ish and instant, Netlify Blobs has no compare-and-set, S3 listings are eventually
 * consistent — so each adapter declares what it can actually promise, and the use cases change
 * behaviour accordingly instead of pretending the differences do not exist.
 */

import type { ArtifactEvent, ArtifactId, ArtifactMeta } from '../domain/artifact/artifact.ts';
import type { StateEntry, StateSummary } from '../domain/state/state.ts';
import type { EventRecord, NewEventRecord } from '../domain/events.ts';
import type { DeadLetter, Subscription } from '../domain/webhook.ts';
import type { ThreadId, ThreadState } from '../domain/comment/thread.ts';

export interface StoreCapabilities {
  /** Can the store refuse a write whose expected version is stale, atomically? */
  readonly atomicConditionalWrite: boolean;
  /** Is a listing immediately consistent after a write? */
  readonly consistentListings: boolean;
  /** Are bodies written all-or-nothing with their metadata? */
  readonly transactionalBodies: boolean;
}

export interface ArtifactStore {
  readonly capabilities: StoreCapabilities;
  get(id: ArtifactId): Promise<ArtifactMeta | null>;
  /**
   * Persist metadata. `expectVersion` means "only if the stored version is this value" — adapters
   * with `atomicConditionalWrite` honour it atomically; the others check and then write, and the
   * caller relies on the optional lock port for in-process serialisation.
   */
  put(meta: ArtifactMeta, options?: { readonly expectVersion?: number | null }): Promise<void>;
  remove(id: ArtifactId): Promise<void>;
  list(owner: string, options?: { readonly limit?: number }): Promise<ArtifactMeta[]>;
  putShare(token: string, id: ArtifactId): Promise<void>;
  resolveShare(token: string): Promise<ArtifactId | null>;
  removeShare(token: string): Promise<void>;
}

/** HTML bodies, keyed `${artifactId}/${version}`. Separate from metadata so listings stay small. */
export interface BodyStore {
  put(key: string, html: string): Promise<void>;
  get(key: string): Promise<string | null>;
  removeArtifact(id: ArtifactId): Promise<number>;
}

/**
 * Artifact state (the `window.storage` equivalent). Keyed by artifact, scope string and key, so a
 * personal scope and a shared one can never collide on the same key.
 *
 * `putIfRev` is optional behaviour, not a separate type: a store that cannot do it atomically must
 * throw `unsupported` rather than pretend, so the caller can decide (the memory and Postgres stores
 * do it; Cloudflare KV cannot).
 */
export interface StateStore {
  get(artifactId: ArtifactId, scope: string, key: string): Promise<StateEntry | null>;
  put(entry: StateEntry): Promise<void>;
  /** CAS on `rev`. `expectRev: null` means "only if absent". False when it lost. */
  putIfRev(entry: StateEntry, expectRev: number | null): Promise<boolean>;
  remove(artifactId: ArtifactId, scope: string, key: string): Promise<boolean>;
  list(artifactId: ArtifactId, scope: string, prefix: string): Promise<StateSummary[]>;
  /** Bytes held by every scope of one artifact, for the quota check. */
  usage(artifactId: ArtifactId): Promise<number>;
}

export interface CommentStore {
  listThreads(artifactId: string): Promise<ThreadState[]>;
  getThread(id: ThreadId): Promise<ThreadState | null>;
  putThread(state: ThreadState): Promise<void>;
}

export interface EventSink {
  publish(events: readonly ArtifactEvent[]): Promise<void>;
}

/**
 * Durable, ordered, cursor-readable events. `append` assigns `seq`; `since` returns records with
 * `seq > after`, oldest first. Both are per artifact on read because that is what a caller has in
 * hand; the sequence itself is global so one cursor can span artifacts.
 */
export interface EventLog {
  append(records: readonly NewEventRecord[]): Promise<number[]>;
  since(artifactId: string, after: number, limit: number): Promise<EventRecord[]>;
  /** Global read across artifacts, which is what a webhook drain needs: one cursor, many artifacts. */
  sinceAll(after: number, limit: number): Promise<EventRecord[]>;
}

export interface Clock {
  now(): Date;
}

export interface IdSource {
  artifactId(): ArtifactId;
  threadId(): ThreadId;
  shareToken(): string;
}

/** HMAC in the reference build; swap for KMS or a database-backed token table. */
export interface TokenSigner {
  sign(payload: string): Promise<string>;
  verify(payload: string, token: string): Promise<boolean>;
}

/** Optional: in-process serialisation per key, for stores without compare-and-set. */
export type Lock = <T>(key: string, fn: () => Promise<T>) => Promise<T>;

/** Run-time services: the ports that are infrastructure-shaped rather than domain-shaped. */
/**
 * Subscriptions and their dead letters. `advance` is the only mutation a delivery makes on a
 * subscription, and it must not move a cursor backwards.
 */
export interface SubscriptionStore {
  put(subscription: Subscription): Promise<void>;
  get(id: string): Promise<Subscription | null>;
  list(ownerId: string): Promise<Subscription[]>;
  /** Every active subscription, for a drain that is not scoped to one owner. */
  listAll(): Promise<Subscription[]>;
  remove(id: string): Promise<boolean>;
  advance(
    id: string,
    patch: {
      cursor?: number;
      consecutiveFailures?: number;
      active?: boolean;
      pending?: Subscription['pending'] | null;
    },
  ): Promise<void>;
  deadLetter(letter: DeadLetter): Promise<void>;
  deadLetters(subscriptionId: string): Promise<DeadLetter[]>;
}

/**
 * One HTTP delivery attempt. A port so webhooks can be handed to Svix/Hookdeck/Convoy (ADR 0003):
 * the reference adapter is in-process, with none of their replay UI or delivery log.
 */
export interface WebhookSender {
  /** True when the endpoint accepted it (2xx). Never throws for a 4xx/5xx — that is a failed attempt. */
  send(input: {
    /** Stable per subscription: a hosted sender creates one endpoint per subscription, not per URL. */
    readonly subscriptionId: string;
    readonly url: string;
    readonly secret: string;
    readonly kind: string;
    readonly deliveryId: string;
    readonly seq: number;
    readonly body: string;
  }): Promise<{ ok: boolean; status: number; error?: string }>;
}

export interface Runtime extends Clock {
  readonly ids: IdSource;
  readonly signer: TokenSigner;
  readonly events: EventSink;
  readonly lock?: Lock;
}

export const NO_EVENTS: EventSink = { publish: async () => {} };
