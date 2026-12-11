/**
 * Sending one message on behalf of the artifact platform — an invite, an access code, a notice.
 *
 * Deliberately narrower than a mailer. The caller names a **transaction** the provider already
 * knows (a template id, an automation trigger id, a named flow) and passes data; it does not build
 * HTML. That keeps copy, styling and legal furniture — unsubscribe links, postal addresses — with
 * the provider, where they can change without a deploy, and it stops a caller from accidentally
 * shipping a page of unstyled text with a raw merge tag in it.
 *
 * Two rules the port exists to enforce:
 *
 *   1. **Idempotency is required, not optional.** Verification codes and invites are retried by
 *      callers that gave up too early, by queue redeliveries and by humans pressing the button
 *      twice. The key must be derived from the business action (`invite:<artifact>:<email>`,
 *      `code:<artifact>:<hash(email|code)>`), never a timestamp or a random value.
 *   2. **`skipped` is a first-class outcome.** An unset key, an unpublished automation or a
 *      provider that answers "nothing to run" is not an error the caller should page on; it is a
 *      message that did not go out, and the caller decides whether that is acceptable. Only a
 *      genuine transport or provider failure throws.
 *
 * Nothing here implies email. A host can implement it over a notification service, a queue, or
 * SMS; the collector's `transaction` is the only provider-specific part.
 */

/** A named flow the provider owns: template id, trigger id, or the host's own event name. */
export type MessageTransaction = string;

export interface MessageSenderInput {
  /** Provider-owned flow that decides subject, body and furniture. */
  readonly transaction: MessageTransaction;
  /** Recipient address. Normalise before calling, so one person cannot become two keys. */
  readonly to: string;
  /** Values the flow interpolates. Keys are the flow's, not this port's. */
  readonly data?: Readonly<Record<string, unknown>>;
  /** Stable per business action. Required: see the note above. */
  readonly idempotencyKey: string;
  /** Optional override for replies; most flows set their own. */
  readonly replyTo?: string;
  /** Optional provider-side brand/account selector, for hosts running several. */
  readonly brand?: string;
}

export type MessageSendResult =
  | { readonly status: 'sent'; readonly runId?: string; readonly messageId?: string }
  /**
   * Nothing was sent and nothing failed: no credential, no published flow, or a provider that
   * declined for a non-error reason. The caller treats it as "the person was not emailed".
   */
  | { readonly status: 'skipped'; readonly reason: string };

export interface MessageSender {
  send(input: MessageSenderInput): Promise<MessageSendResult>;
}
