/**
 * Webhooks: the subscription surface, and the drain that delivers.
 *
 * The drain is pull-based on purpose. Nothing here spawns a timer or keeps a queue in memory: a cron,
 * a queue consumer, or `POST /api/webhooks/drain` calls `drain()` and each call does a bounded amount
 * of work. That is what makes it safe on a serverless host, and what lets the retry schedule survive
 * a restart — the cursor and the pending attempt live on the subscription, not in this process.
 *
 * Delivery is at-least-once. A consumer that needs dedupe keys on `deliveryId`, which is derived from
 * (subscription, seq), so a retry is recognisable as the same delivery.
 */

import { notFound } from '../domain/errors.ts';
import { invalid } from '../domain/errors.ts';
import {
  assertKinds,
  assertPublicHttpsUrl,
  backoffSeconds,
  kindOf,
  matches,
  type DeadLetter,
  type Subscription,
} from '../domain/webhook.ts';
import type { EventRecord } from '../domain/events.ts';
import type { Clock, EventLog, IdSource, SubscriptionStore, WebhookSender } from '../ports/index.ts';

export interface WebhookDeps {
  readonly subscriptions: SubscriptionStore;
  readonly log: EventLog;
  readonly sender: WebhookSender;
  readonly runtime: Clock & { readonly ids: IdSource };
  readonly maxAttempts?: number;
  readonly disableAfter?: number;
  readonly batch?: number;
}

export interface CreateSubscriptionInput {
  readonly ownerId: string;
  readonly url: string;
  readonly kinds?: unknown;
  readonly artifactIds?: unknown;
}

export interface DrainResult {
  readonly delivered: number;
  readonly retrying: number;
  readonly deadLettered: number;
  readonly subscriptions: number;
}

export interface WebhookService {
  create(input: CreateSubscriptionInput): Promise<Subscription>;
  list(ownerId: string): Promise<Subscription[]>;
  remove(id: string, ownerId: string): Promise<boolean>;
  rotate(id: string, ownerId: string): Promise<Subscription>;
  deadLetters(id: string, ownerId: string): Promise<DeadLetter[]>;
  drain(options?: { readonly subscriptionId?: string; readonly ownerId?: string; readonly limit?: number }): Promise<DrainResult>;
}

const asStringArray = (input: unknown, field: string): string[] => {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.some((entry) => typeof entry !== 'string')) {
    throw invalid(`${field} must be an array of strings`, {});
  }
  return [...new Set(input as string[])];
};

const randomSecret = (): string => {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `whsec_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
};

export function deliveryIdFor(subscriptionId: string, seq: number): string {
  return `evt_${subscriptionId.slice(-8)}_${seq}`;
}

/** The exact bytes a consumer receives. Kept in one place so the signature always covers what is sent. */
export function webhookBody(subscriptionId: string, record: EventRecord, kind: string): string {
  return JSON.stringify({
    id: deliveryIdFor(subscriptionId, record.seq),
    kind,
    seq: record.seq,
    artifactId: record.artifactId,
    createdAt: record.at,
    data: record.event,
  });
}

export function createWebhookService(deps: WebhookDeps): WebhookService {
  const maxAttempts = deps.maxAttempts ?? 6;
  const disableAfter = deps.disableAfter ?? 20;
  const batch = deps.batch ?? 50;

  const ownedOrThrow = async (id: string, ownerId: string): Promise<Subscription> => {
    const subscription = await deps.subscriptions.get(id);
    // A subscription belongs to one person; someone else's id is a 404, not a 403.
    if (!subscription || subscription.ownerId !== ownerId) throw notFound('No such subscription', { id });
    return subscription;
  };

  const attempt = async (
    subscription: Subscription,
    record: EventRecord,
    kind: string,
    attempts: number,
  ): Promise<{ ok: boolean; status: number; error?: string }> =>
    deps.sender.send({
      subscriptionId: subscription.id,
      url: subscription.url,
      secret: subscription.secret,
      kind,
      deliveryId: deliveryIdFor(subscription.id, record.seq),
      seq: record.seq,
      body: webhookBody(subscription.id, record, kind),
    });

  return {
    async create({ ownerId, url, kinds, artifactIds }) {
      const subscription: Subscription = {
        id: `sub_${deps.runtime.ids.shareToken().slice(0, 24)}`,
        ownerId,
        url: assertPublicHttpsUrl(url),
        secret: randomSecret(),
        kinds: assertKinds(kinds),
        artifactIds: asStringArray(artifactIds, 'artifactIds'),
        active: true,
        cursor: 0,
        createdAt: deps.runtime.now().toISOString(),
        consecutiveFailures: 0,
      };
      await deps.subscriptions.put(subscription);
      return subscription;
    },

    list(ownerId) {
      return deps.subscriptions.list(ownerId);
    },

    async remove(id, ownerId) {
      await ownedOrThrow(id, ownerId);
      return deps.subscriptions.remove(id);
    },

    async rotate(id, ownerId) {
      const current = await ownedOrThrow(id, ownerId);
      const rotated: Subscription = { ...current, secret: randomSecret() };
      await deps.subscriptions.put(rotated);
      return rotated;
    },

    async deadLetters(id, ownerId) {
      await ownedOrThrow(id, ownerId);
      return deps.subscriptions.deadLetters(id);
    },

    async drain({ subscriptionId, ownerId, limit } = {}) {
      // A drain is either one subscription, one owner's subscriptions, or everything (a cron).
      const targets = subscriptionId
        ? [await deps.subscriptions.get(subscriptionId)].filter((entry): entry is Subscription => entry !== null)
        : ownerId
          ? await deps.subscriptions.list(ownerId)
          : await deps.subscriptions.listAll();

      let delivered = 0;
      let retrying = 0;
      let deadLettered = 0;

      for (const subscription of targets) {
        if (!subscription.active) continue;
        const now = deps.runtime.now().getTime();

        // A pending attempt that is not due yet is skipped, not failed: the schedule is the point.
        if (subscription.pending && new Date(subscription.pending.nextAttemptAt).getTime() > now) continue;

        const records = await deps.log.sinceAll(subscription.cursor, (limit ?? batch) + 1);
        const due = subscription.pending
          ? records.filter((record) => record.seq === subscription.pending!.seq)
          : records;

        const attemptsSoFar = subscription.pending?.attempts ?? 0;
        for (const record of due) {
          const kind = kindOf(record.event);
          if (!matches(subscription, record.artifactId, kind)) {
            // Skipped through the filter: advance so it is not re-read on every drain.
            await deps.subscriptions.advance(subscription.id, { cursor: record.seq, pending: null });
            continue;
          }

          const result = await attempt(subscription, record, kind, attemptsSoFar + 1);
          if (result.ok) {
            delivered += 1;
            await deps.subscriptions.advance(subscription.id, { cursor: record.seq, pending: null, consecutiveFailures: 0 });
            continue;
          }

          const attempts = attemptsSoFar + 1;
          const error = result.error ?? `endpoint answered ${result.status}`;

          if (attempts >= maxAttempts) {
            deadLettered += 1;
            const failures = subscription.consecutiveFailures + 1;
            await deps.subscriptions.deadLetter({
              subscriptionId: subscription.id,
              seq: record.seq,
              kind,
              attempts,
              lastError: error,
              at: deps.runtime.now().toISOString(),
            });
            await deps.subscriptions.advance(subscription.id, {
              cursor: record.seq,
              pending: null,
              consecutiveFailures: failures,
              // A subscription that dead-letters this many in a row is broken (bad URL, revoked
              // secret); leaving it active would keep burning the drain on it forever.
              ...(failures >= disableAfter ? { active: false } : {}),
            });
          } else {
            retrying += 1;
            await deps.subscriptions.advance(subscription.id, {
              pending: {
                seq: record.seq,
                artifactId: record.artifactId,
                attempts,
                nextAttemptAt: new Date(now + backoffSeconds(attempts) * 1000).toISOString(),
                lastError: error,
              },
            });
          }
          // One event at a time per subscription: a failure stops the run so ordering holds.
          break;
        }
      }

      return { delivered, retrying, deadLettered, subscriptions: targets.length };
    },
  };
}
