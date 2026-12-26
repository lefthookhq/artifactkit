/**
 * "I can see this is private — may I have access?"
 *
 * A request is not a grant and must never become one by accident: it is a row saying someone asked,
 * what for, and whether anyone answered. The decision stays with the owner, and the only thing this
 * store can do is record it.
 *
 * Keyed by `(artifact, email)` with one live request per pair, because a second ask from the same
 * person is the same question — re-asking after a denial replaces the row rather than queuing a
 * second one an owner has to reconcile.
 */

export type AccessRequestStatus = 'pending' | 'approved' | 'denied';

export interface AccessRequest {
  readonly artifactId: string;
  /** Lower-cased. The address is the identity here; a display name is a courtesy. */
  readonly email: string;
  readonly name?: string;
  /** Anything the visitor chose to add when asking. */
  readonly note?: string;
  readonly status: AccessRequestStatus;
  readonly requestedAt: string;
  readonly decidedAt?: string;
  readonly decidedBy?: string;
}

export interface AccessRequestStore {
  /** Create or re-open a request for `(artifactId, email)`. */
  put(request: AccessRequest): Promise<void>;
  get(artifactId: string, email: string): Promise<AccessRequest | null>;
  /** Newest first. Absent `status` returns every request for the artifact. */
  list(artifactId: string, options?: { status?: AccessRequestStatus; limit?: number }): Promise<readonly AccessRequest[]>;
  /** Remove every request of an artifact (it was deleted). Returns how many went. */
  removeArtifact(artifactId: string): Promise<number>;
  /**
   * Optional person sweep (`erasePerson`): remove every request from this address (trimmed, lower-cased; matched
   * exactly, ignoring case) on every artifact. Returns how many went. Idempotent.
   */
  removePerson?(email: string): Promise<number>;
}
