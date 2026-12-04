/**
 * The ledger behind one-time upload tickets (ADR 0005 section 8).
 *
 * A ticket lets a caller who cannot, or should not, pass a large page through an agent's context
 * `PUT` it directly. The signed token only says "ticket `id`, for `scope`, until `exp`"; everything
 * the ticket may do (which operation, whose artifact, which version guard, the declared
 * capabilities) is bound HERE at mint time by the authenticated caller, so the uploader cannot widen it.
 *
 * `take` is the whole point of the port: it removes and returns the record in one step, so a ticket
 * works at most once even under concurrent redemption. A store that cannot make that atomic must say
 * so in `capabilities`, and a deployment with several instances needs a shared one (a Durable Object,
 * a database row with a conditional delete); the memory adapter is single-process.
 */

export interface UploadTicketRecord {
  readonly id: string;
  /** The artifact id the ticket is for, or `new` for a publish. */
  readonly scope: string;
  readonly operation: 'publish' | 'update';
  /** The principal who minted it; the artifact's owner for a publish. */
  readonly owner: string;
  /** Seconds since epoch. */
  readonly expiresAt: number;
  readonly maxBytes: number;
  /** title, description, capabilities, contract, normalize, expectedVersion: fixed by the minter. */
  readonly params: Readonly<Record<string, unknown>>;
}

export interface UploadTicketLedgerCapabilities {
  /** Is `take` atomic, so one ticket cannot be redeemed twice by two racing requests? */
  readonly atomicTake: boolean;
}

export interface UploadTicketLedger {
  readonly capabilities: UploadTicketLedgerCapabilities;
  put(record: UploadTicketRecord): Promise<void>;
  /** Remove and return the record if it exists and has not expired at `nowSeconds`; otherwise null. */
  take(id: string, nowSeconds: number): Promise<UploadTicketRecord | null>;
}
