/**
 * Who besides the owner may use an artifact, and at what level (ADR 0007).
 *
 * Deliberately tiny: a grant is `(artifact, subject) -> level`, `put` replaces the level for that
 * subject, and `remove` is idempotent. What a set of grants *means* for a visitor is domain logic
 * (`levelFor`); a store only keeps rows. An artifact with no grants has exactly one reader, its
 * owner, which is why a deployment that never adds a store keeps working unchanged.
 */

import type { Grant, GrantSubject } from '../domain/grant/grant.ts';

export interface GrantStoreCapabilities {
  /** Is a listing immediately consistent after a write? */
  readonly consistentListings: boolean;
}

export interface GrantStore {
  readonly capabilities: GrantStoreCapabilities;
  /** Create or replace the grant for `(artifactId, subject)`. */
  put(grant: Grant): Promise<void>;
  /** True when a grant existed. */
  remove(artifactId: string, subject: GrantSubject): Promise<boolean>;
  list(artifactId: string): Promise<Grant[]>;
  /** Drop every grant of an artifact (it was deleted). Returns how many went. */
  removeArtifact(artifactId: string): Promise<number>;
  /**
   * Optional person sweep (`erasePerson`): remove every `email` grant for this address (trimmed, lower-cased;
   * matched exactly, ignoring case) on every artifact. Returns how many went. `principal` grants are keyed by the
   * host's own ids and stay. Idempotent.
   */
  removePerson?(email: string): Promise<number>;
}
