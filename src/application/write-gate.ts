/**
 * The write gate (ADR 0011 section 6): a host-provided switch that pauses every mutation while reads keep
 * working, for maintenance or a storage migration.
 *
 * The gate is consulted per call, so a flag can flip without a restart. No gate means no check, and the
 * behaviour is byte for byte what it was.
 *
 * Order, the contract every surface follows:
 *
 *   authenticate  ->  gate  ->  validate and execute
 *
 * A caller who cannot authenticate is refused with the ordinary 401/403 and never learns that writes are
 * paused. Upload redemption has no authentication (the ticket is the credential), so there the order is
 * ticket shape, signature, expiry and scope, then declared size, then the gate, then the ticket is spent.
 * A paused upload therefore leaves the ticket unspent.
 */

import { unavailable } from '../domain/errors.ts';

/** What is being attempted. Stable strings a host may branch on (for example to pause only uploads). */
export type WriteOp =
  | 'publish'
  | 'update'
  | 'delete'
  | 'restore'
  | 'share'
  | 'unshare'
  /** The owner changed who may see an artifact (`artifact_visibility`, ADR 0011). */
  | 'visibility'
  | 'upload_mint'
  | 'upload_redeem'
  | 'state_write'
  | 'data_write'
  | 'asset_write'
  | 'webhook_write'
  | 'access_write'
  | 'invite'
  | 'embed_write'
  /** A comment, reply or resolve. Gated only when the host passes `gateComments: true`. */
  | 'comment_write';

export interface WriteGateContext {
  readonly op: WriteOp;
  /** The authenticated caller, when there is one (not for upload redemption). */
  readonly principal?: string;
}

export type WriteGateState =
  | { readonly open: true }
  | {
      readonly open: false;
      /** Shown to the caller as the error message. Do not put anything private in it. */
      readonly message: string;
      /** Becomes `Retry-After` on the REST 503 and `retryAfterSeconds` in the MCP error. Default for REST: 30. */
      readonly retryAfterSeconds?: number;
    };

export interface WriteGate {
  /** Evaluated on every mutating call. May also throw a `DomainError('unavailable', ...)` itself. */
  check(context: WriteGateContext): WriteGateState | Promise<WriteGateState>;
}

export const DEFAULT_PAUSED_MESSAGE = 'Changes are temporarily paused. Viewing remains available. Please retry later.';

/** Throws `unavailable` when the gate is closed. Anything that is not exactly `{ open: true }` counts as closed. */
export async function assertWritesOpen(
  deps: { readonly writeGate?: WriteGate | undefined },
  op: WriteOp,
  principal?: string,
): Promise<void> {
  const gate = deps.writeGate;
  if (!gate) return;
  const state = await gate.check({ op, ...(principal === undefined ? {} : { principal }) });
  if (state && state.open === true) return;
  const closed = state && state.open === false ? state : undefined;
  throw unavailable(
    typeof closed?.message === 'string' && closed.message !== '' ? closed.message : DEFAULT_PAUSED_MESSAGE,
    typeof closed?.retryAfterSeconds === 'number' ? { retryAfterSeconds: closed.retryAfterSeconds } : {},
  );
}
