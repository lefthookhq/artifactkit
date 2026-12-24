/**
 * One-time codes that prove someone controls the address they typed.
 *
 * The store mints the code and keeps only a hash of it. That is deliberate: a code is a credential
 * for as long as it lives, so nothing that lists rows, dumps a table or reads a backup should be
 * able to reconstruct one. Issuing therefore returns the plaintext exactly once — the caller sends
 * it and forgets it — and the store never hands it back again.
 *
 * Three rules the port exists to make unavoidable:
 *
 *   1. **Single use.** `consume` answers true once per issued code. A second attempt with the same
 *      digits is a false, even if nothing else changed.
 *   2. **Bounded attempts.** A six-digit code is 10^6 guesses; a store that accepts unlimited tries
 *      has no security at all. Implementations must cap attempts per (artifact, email) and treat a
 *      spent budget as failure until a new code is issued.
 *   3. **Expiry is the store's, not the caller's.** The issuer passes a TTL and trusts the store to
 *      stop honouring the code after it, including across restarts.
 *
 * Keyed by `(artifact, email)`: one live code per person per artifact, so asking again replaces the
 * old one rather than leaving two working codes in the wild.
 */

export interface IssuedVerificationCode {
  /** Plaintext, shown once. Never persisted by the store, never logged by it. */
  readonly code: string;
  /** ISO timestamp after which `consume` refuses it. */
  readonly expiresAt: string;
}

export interface VerificationCodeStore {
  /** Optional removal sweep: drop every outstanding code of one artifact and return how many went. Idempotent. */
  removeArtifact?(artifactId: string): Promise<number>;
  /**
   * Optional person sweep (`erasePerson`): drop every outstanding code of this address (trimmed, lower-cased;
   * matched exactly, ignoring case) on every artifact. Returns how many went. Idempotent.
   */
  removePerson?(email: string): Promise<number>;
  /**
   * Mint a code for `(artifactId, email)`, replacing any live one. Implementations pick the alphabet
   * and length; six digits is the floor this port expects.
   */
  issue(input: { artifactId: string; email: string; ttlSeconds: number }): Promise<IssuedVerificationCode>;
  /** Verify and spend. True exactly once per issued code, within its TTL and attempt budget. */
  consume(input: { artifactId: string; email: string; code: string }): Promise<boolean>;
  /** Drop any live code (access revoked, address changed). True when one existed. */
  revoke(input: { artifactId: string; email: string }): Promise<boolean>;
}
