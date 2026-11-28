/**
 * The in-process webhook sender: one HTTPS POST with an HMAC signature.
 *
 * A 2xx is a delivery. Anything else — including a thrown fetch, a timeout, or a redirect to somewhere
 * private — is a failed attempt, returned rather than thrown, because the drain decides whether to
 * retry. Timeouts are enforced here so a slow consumer cannot hold a drain open.
 */

import { createHmac } from 'node:crypto';
import { signatureBase } from '../../domain/webhook.ts';
import type { WebhookSender } from '../../ports/index.ts';

export interface InProcessSenderOptions {
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export function createInProcessSender(options: InProcessSenderOptions = {}): WebhookSender {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5000;
  const now = options.now ?? Date.now;

  return {
    async send({ url, secret, kind, deliveryId, seq, body }) {
      // Seconds, not milliseconds: the header is read by a consumer's HMAC, and a millisecond value
      // silently doubles the replay window every verifier allows.
      const timestamp = Math.floor(now() / 1000);
      const signature = createHmac('sha256', secret).update(signatureBase(timestamp, body)).digest('hex');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await doFetch(url, {
          method: 'POST',
          // `redirect: 'manual'`: a 302 to 169.254.169.254 is exactly the SSRF the URL check cannot
          // catch, because the check happens at subscription time, not at delivery time.
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            'user-agent': 'artifactkit-webhooks/1',
            'x-artifactkit-event': kind,
            'x-artifactkit-delivery': deliveryId,
            'x-artifactkit-seq': String(seq),
            'x-artifactkit-timestamp': String(timestamp),
            'x-artifactkit-signature': `sha256=${signature}`,
          },
          body,
        });

        // A consumer must not be asked to follow a redirect we did not authorize.
        if (response.status >= 300 && response.status < 400) {
          return { ok: false, status: response.status, error: `endpoint redirected (${response.status}); webhook endpoints must answer directly` };
        }
        return { ok: response.ok, status: response.status };
      } catch (error) {
        return { ok: false, status: 0, error: error instanceof Error ? error.message : 'delivery failed' };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
