/**
 * A host's own notification service as a `MessageSender`.
 *
 * The point of this adapter is the topology, not the protocol: an app that already owns a sender
 * — left Hook's unified API, a task manager's mail route — keeps the provider key there and the
 * artifact platform calls it. One holder of the credential, one place to see every message the
 * business sends, and an artifact install never needs a provider SDK.
 *
 * Wire contract (deliberately boring, so any HTTP service can satisfy it):
 *
 *   POST <url>          Authorization: Bearer <token>   (optional)
 *   { transaction, to, data, idempotencyKey, replyTo? }
 *   2xx  -> { status?: 'sent' | 'skipped', reason?, messageId? }
 *
 * A 2xx with `status: 'skipped'` is honoured: the host knows something the caller does not
 * (suppressed address, no template yet). Anything else non-2xx throws.
 */

import type { MessageSendResult, MessageSender, MessageSenderInput } from '../../ports/index.ts';

export interface HttpMessageSenderOptions {
  readonly url: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  /** Extra headers, for hosts that route by tenant. */
  readonly headers?: Readonly<Record<string, string>>;
}

interface HttpMessageBody {
  readonly status?: 'sent' | 'skipped';
  readonly reason?: string;
  readonly messageId?: string;
}

export function createHttpMessageSender(options: HttpMessageSenderOptions): MessageSender {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;

  return {
    async send(input: MessageSenderInput): Promise<MessageSendResult> {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.headers ?? {}),
      };
      if (options.token) headers.Authorization = `Bearer ${options.token}`;

      const response = await doFetch(options.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          transaction: input.transaction,
          to: input.to,
          data: input.data ?? {},
          idempotencyKey: input.idempotencyKey,
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`message endpoint failed (${response.status}): ${detail.slice(0, 200)}`);
      }

      const body = (await response.json().catch(() => ({}))) as HttpMessageBody;
      if (body.status === 'skipped') return { status: 'skipped', reason: body.reason ?? 'host-skipped' };
      return { status: 'sent', ...(body.messageId ? { messageId: body.messageId } : {}) };
    },
  };
}
