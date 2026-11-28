/**
 * Delivery through Svix instead of the in-process sender (ADR 0003, "delivery is a port").
 *
 * What they take over: the endpoint registry, retries and backoff, the signing scheme, the delivery
 * log and the replay UI. What stays ours: the event catalogue, the payload, and the outbox cursor —
 * which is why a Svix outage does not lose events: the drain only advances after their API accepts
 * the message, and the message id is our `deliveryId`, so a retry is a dedupe there rather than a
 * second delivery to the consumer.
 *
 * An endpoint is created lazily, once per subscription, on the first send. That keeps the adapter a
 * pure `WebhookSender` — no provisioning step and no second wire protocol for callers to learn.
 */

import type { WebhookSender } from '../../ports/index.ts';

export interface SvixOptions {
  readonly apiKey: string;
  /** Svix "app" (their tenant). One app is enough for a single deployment. */
  readonly appId?: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  /** Event type name sent to Svix. Their UI groups by it, and consumers filter on it. */
  readonly eventTypePrefix?: string;
}

export interface SvixSender extends WebhookSender {
  /** Test/debug: what has been provisioned so far. */
  readonly endpoints: ReadonlyMap<string, string>;
}

export function createSvixSender(options: SvixOptions): SvixSender {
  const doFetch = options.fetch ?? fetch;
  const baseUrl = (options.baseUrl ?? 'https://api.svix.com').replace(/\/+$/, '');
  const appId = options.appId ?? 'artifactkit';
  const prefix = options.eventTypePrefix ?? 'artifactkit.';
  const endpoints = new Map<string, string>();

  const call = (path: string, init: RequestInit = {}) =>
    doFetch(`${baseUrl}/api/v1/app/${encodeURIComponent(appId)}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(init.headers ?? {}),
      },
    });

  return {
    endpoints,

    async send({ subscriptionId, url, kind, deliveryId, body }) {
      try {
        // 1. Provision the endpoint if this subscription has not been seen yet.
        if (!endpoints.has(subscriptionId)) {
          const created = await call('/endpoint', {
            method: 'POST',
            body: JSON.stringify({ url, description: `artifactkit ${subscriptionId}`, version: 1 }),
          });
          if (!created.ok && created.status !== 409) {
            return { ok: false, status: created.status, error: `svix endpoint create failed: ${created.status}` };
          }
          endpoints.set(subscriptionId, url);
        }

        // 2. Send the message. `id` is our delivery id, so Svix dedupes a retry of the same event.
        const response = await call('/msg', {
          method: 'POST',
          body: JSON.stringify({
            eventType: `${prefix}${kind}`,
            eventId: deliveryId,
            payload: JSON.parse(body) as unknown,
            channels: [subscriptionId],
          }),
        });
        return response.ok
          ? { ok: true, status: response.status }
          : { ok: false, status: response.status, error: `svix send failed: ${response.status}` };
      } catch (error) {
        return { ok: false, status: 0, error: error instanceof Error ? error.message : 'svix request failed' };
      }
    },
  };
}
