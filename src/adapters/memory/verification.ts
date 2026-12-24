/**
 * Verification codes in memory: the reference implementation of `VerificationCodeStore`.
 *
 * Six digits from a CSPRNG, SHA-256 of `artifactId|email|code` at rest, single use, five attempts,
 * expiry checked against the wall clock. A deployment with several instances needs a shared store —
 * this one is per process, which is the honest limit of a memory adapter and the reason the port
 * exists rather than a hard-coded Map.
 */

import { createHash, randomInt } from 'node:crypto';
import type { IssuedVerificationCode, VerificationCodeStore } from '../../ports/index.ts';

const MAX_ATTEMPTS = 5;

interface Record_ {
  readonly hash: string;
  readonly expiresAtMs: number;
  attempts: number;
}

const hashOf = (artifactId: string, email: string, code: string): string =>
  createHash('sha256').update(`${artifactId}|${email.toLowerCase()}|${code}`).digest('hex');

export function createMemoryVerificationCodeStore(options: { now?: () => number } = {}): VerificationCodeStore {
  const rows = new Map<string, Record_>();
  const now = options.now ?? (() => Date.now());
  const key = (artifactId: string, email: string) => `${artifactId}|${email.trim().toLowerCase()}`;

  return {
    async removeArtifact(artifactId) {
      let n = 0;
      for (const k of [...rows.keys()]) if (k.startsWith(`${artifactId}|`)) { rows.delete(k); n++; }
      return n;
    },

    async removePerson(email) {
      let n = 0;
      // The address is everything after the first `|`: artifact ids have none, a local part may.
      for (const k of rows.keys()) if (k.slice(k.indexOf('|') + 1) === email.toLowerCase()) { rows.delete(k); n++; }
      return n;
    },

    async issue({ artifactId, email, ttlSeconds }): Promise<IssuedVerificationCode> {
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const expiresAtMs = now() + ttlSeconds * 1000;
      rows.set(key(artifactId, email), {
        hash: hashOf(artifactId, email, code),
        expiresAtMs,
        attempts: 0,
      });
      return { code, expiresAt: new Date(expiresAtMs).toISOString() };
    },

    async consume({ artifactId, email, code }) {
      const k = key(artifactId, email);
      const row = rows.get(k);
      // Unknown address, spent code and revoked code all answer the same way, so the endpoint is
      // not an oracle for which addresses were ever invited.
      if (!row) return false;
      if (row.expiresAtMs <= now()) {
        rows.delete(k);
        return false;
      }
      if (row.attempts >= MAX_ATTEMPTS) return false;
      row.attempts += 1;
      if (row.hash !== hashOf(artifactId, email, code)) return false;
      rows.delete(k); // single use: spending it removes it
      return true;
    },

    async revoke({ artifactId, email }) {
      return rows.delete(key(artifactId, email));
    },
  };
}
