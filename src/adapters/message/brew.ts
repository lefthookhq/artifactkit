/**
 * Brew (brew.new) as a `MessageSender`: one template/automation trigger id per transaction.
 *
 * Brew's model is "fire an event, a published automation decides what happens", so `transaction`
 * is a trigger event id. A key without a published automation answers `422 NO_PUBLISHED_AUTOMATION`,
 * which is the expected state while copy is still being written — that is a skip, not an error.
 *
 * Timeouts are built in and cannot be forgotten by a caller: a stalled connection would otherwise
 * hang the request that triggered the invite. The caller's own signal is honoured too; whichever
 * fires first wins.
 */

import type { MessageSendResult, MessageSender, MessageSenderInput } from '../../ports/index.ts';

export interface BrewMessageSenderOptions {
  /** Sending credential. Absent means every send is skipped, and says so. */
  readonly apiKey?: string;
  /** Brand to send as. Absent omits the header, which org-scoped keys reject for brand routes. */
  readonly brandId?: string;
  /** Defaults to `https://brew.new/api`. */
  readonly baseUrl?: string;
  /** Defaults to 8000 ms. */
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

const DEFAULT_BASE = 'https://brew.new/api';
const DEFAULT_TIMEOUT_MS = 8_000;

interface BrewErrorBody {
  readonly error?: { readonly code?: string; readonly message?: string };
  readonly automationRunIds?: readonly string[];
}

export function createBrewMessageSender(options: BrewMessageSenderOptions): MessageSender {
  const base = (options.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch = options.fetch ?? fetch;

  return {
    async send(input: MessageSenderInput): Promise<MessageSendResult> {
      if (!options.apiKey) {
        // Loud but not fatal: the host still serves pages, it just cannot email about them.
        console.warn(`[message/brew] no API key; skipping ${input.transaction} to ${input.to}`);
        return { status: 'skipped', reason: 'no-api-key' };
      }

      const headers: Record<string, string> = {
        Authorization: `Bearer ${options.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': input.idempotencyKey.slice(0, 100),
      };
      const brand = input.brand ?? options.brandId;
      if (brand) headers['X-Brand-Id'] = brand;

      const response = await doFetch(
        `${base}/v1/automations/triggers/${encodeURIComponent(input.transaction)}/fire`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ payload: { ...(input.data ?? {}), email: input.to } }),
          signal: AbortSignal.timeout(timeoutMs),
        },
      );

      const text = await response.text().catch(() => '');
      let body: BrewErrorBody = {};
      try {
        body = text ? (JSON.parse(text) as BrewErrorBody) : {};
      } catch {
        /* a non-JSON body is handled by the status check below */
      }

      if (response.status === 422 && body.error?.code === 'NO_PUBLISHED_AUTOMATION') {
        return { status: 'skipped', reason: 'no-published-automation' };
      }
      if (!response.ok) {
        throw new Error(
          `brew ${input.transaction} failed (${response.status}): ${body.error?.code ?? body.error?.message ?? text.slice(0, 200)}`,
        );
      }
      return { status: 'sent', ...(body.automationRunIds?.[0] ? { runId: body.automationRunIds[0] } : {}) };
    },
  };
}
