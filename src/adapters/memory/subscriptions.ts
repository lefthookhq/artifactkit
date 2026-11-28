/**
 * Subscriptions and dead letters in memory — the reference store, and what the webhook tests run on.
 */

import type { DeadLetter, Subscription } from '../../domain/webhook.ts';
import type { SubscriptionStore } from '../../ports/index.ts';

export interface MemorySubscriptionStore extends SubscriptionStore {
  readonly all: ReadonlyMap<string, Subscription>;
  readonly letters: readonly DeadLetter[];
}

export function createMemorySubscriptionStore(): MemorySubscriptionStore {
  const all = new Map<string, Subscription>();
  const letters: DeadLetter[] = [];

  return {
    all,
    letters,

    async put(subscription) {
      all.set(subscription.id, subscription);
    },

    async get(id) {
      return all.get(id) ?? null;
    },

    async list(ownerId) {
      return [...all.values()].filter((subscription) => subscription.ownerId === ownerId);
    },

    async listAll() {
      return [...all.values()];
    },

    async remove(id) {
      return all.delete(id);
    },

    async advance(id, patch) {
      const current = all.get(id);
      if (!current) return;
      const { pending: _currentPending, ...rest } = current;
      const next: Subscription = {
        ...rest,
        ...(patch.cursor === undefined ? {} : { cursor: patch.cursor }),
        ...(patch.consecutiveFailures === undefined ? {} : { consecutiveFailures: patch.consecutiveFailures }),
        ...(patch.active === undefined ? {} : { active: patch.active }),
        ...(patch.pending === undefined || patch.pending === null ? {} : { pending: patch.pending }),
      };
      // `pending: null` clears the field rather than storing a null.
      all.set(id, next);
    },

    async deadLetter(letter) {
      letters.push(letter);
    },

    async deadLetters(subscriptionId) {
      return letters.filter((letter) => letter.subscriptionId === subscriptionId);
    },
  };
}
