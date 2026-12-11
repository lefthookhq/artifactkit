/**
 * Messages in memory: the reference implementation of `MessageSender`, for tests and demos.
 *
 * It records what was asked for and can be told to answer `skipped`, which is the outcome most
 * hosts forget to test — a code that "sent" versus a code that quietly did not.
 */

import type { MessageSendResult, MessageSender, MessageSenderInput } from '../../ports/index.ts';

export interface MemoryMessageSender extends MessageSender {
  readonly sent: readonly MessageSenderInput[];
  /** Force the next `count` sends to answer skipped, for the failure path in a host's tests. */
  skipNext(count: number, reason?: string): void;
  reset(): void;
}

export function createMemoryMessageSender(): MemoryMessageSender {
  const sent: MessageSenderInput[] = [];
  let skips = 0;
  let reason = 'scripted-skip';
  return {
    get sent() {
      return sent;
    },
    skipNext(count, why = 'scripted-skip') {
      skips = count;
      reason = why;
    },
    reset() {
      sent.length = 0;
      skips = 0;
    },
    async send(input: MessageSenderInput): Promise<MessageSendResult> {
      if (skips > 0) {
        skips -= 1;
        return { status: 'skipped', reason };
      }
      sent.push(input);
      return { status: 'sent', messageId: `memory-${sent.length}` };
    },
  };
}
