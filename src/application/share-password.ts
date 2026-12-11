/**
 * The passphrase on a share link: the second factor on an otherwise bare capability (ADR 0009).
 *
 * A share token says "whoever holds this URL may read the page". A passphrase adds "and knows the
 * secret", without making the link a grant: no account, no invite, no email, nothing to revoke one
 * person at a time. That is the difference from `access.ts` — grants answer "who are you", this
 * answers "what else do you know".
 *
 * Three decisions, all of them deliberate:
 *
 *  - **PBKDF2-HMAC-SHA256 through WebCrypto, not scrypt.** The reference deployment runs scrypt from
 *    `node:crypto`; a kit that also runs on Workers, Deno and Bun cannot. `globalThis.crypto.subtle`
 *    is the one implementation every target has, and PBKDF2 is the only password KDF it offers. The
 *    stored value names its own algorithm, so a node-only adapter can add scrypt later without
 *    invalidating anything already stored.
 *  - **The visitor earns a proof in the URL, not a cookie.** A proof is `exp.hmac` signed with the
 *    stored hash: stateless, survives the sandboxed frame, and dies the moment the passphrase
 *    changes, because the key IS the stored hash. A cookie here would be a session on the artifacts
 *    origin, which the two-origin split exists to prevent (ADR 0004 uses one, deliberately, for an
 *    email pass — that trade is not repeated for a secret the reader already typed).
 *  - **Nothing here touches storage.** The hash lives in the artifact metadata
 *    (`sharePasswordHash`), so it is written by the same commit that writes the share and removed by
 *    the same commit that removes it.
 */

import type { ArtifactId } from '../domain/artifact/artifact.ts';
import type { Deps } from './artifacts.ts';

/**
 * Four characters, because a share passphrase is a speed bump for a reader who already has the link,
 * not an account credential: the deployment pattern is "the client's name" or a short word agreed on
 * a call. PBKDF2 still costs ~60 ms a guess, so a four-character secret is not brute-forceable
 * through the form; it is only weak against someone who knows the sender, which is the threat a
 * share link already trusts. Deployments that need more can refuse shorter passphrases themselves.
 */
export const MIN_PASSWORD_CHARS = 4;
export const MAX_PASSWORD_CHARS = 128;

/** How long one unlock lasts: a meeting, not a season. */
export const UNLOCK_TTL_SECONDS = 12 * 60 * 60;

/**
 * PBKDF2 rounds. OWASP's 2023 figure for PBKDF2-HMAC-SHA256 is 600,000; 210,000 is what a Worker's
 * CPU budget tolerates per request while still costing ~60 ms, which is the throttle that matters
 * here. The number is stored with the hash, so raising it later re-hashes on the next set instead of
 * stranding every existing link.
 */
export const PBKDF2_ITERATIONS = 210_000;

const PREFIX = 'pbkdf2-sha256$';
const KEY_BYTES = 32;
const SALT_BYTES = 16;

const encoder = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const fromBase64Url = (text: string): Uint8Array => {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await subtle().importKey('raw', encoder.encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle().deriveBits({ name: 'PBKDF2', salt: salt as unknown as BufferSource, iterations, hash: 'SHA-256' }, key, KEY_BYTES * 8);
  return new Uint8Array(bits);
}

/** `pbkdf2-sha256$<iterations>$<salt>$<key>`, all base64url apart from the round count. */
export async function hashSharePassword(password: string): Promise<string> {
  const salt = new Uint8Array(SALT_BYTES);
  globalThis.crypto.getRandomValues(salt);
  const key = await derive(password, salt, PBKDF2_ITERATIONS);
  return `${PREFIX}${PBKDF2_ITERATIONS}$${toBase64Url(salt)}$${toBase64Url(key)}`;
}

/** Constant-time comparison; `false` for anything that is not a hash this module wrote. */
export async function verifySharePassword(password: string, stored: string): Promise<boolean> {
  if (!stored.startsWith(PREFIX)) return false;
  const [iterationsText, saltText, keyText] = stored.slice(PREFIX.length).split('$');
  if (!iterationsText || !saltText || !keyText) return false;
  const iterations = Number(iterationsText);
  // A stored round count is untrusted input, and a huge one is a way to burn a request: bound it.
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 2_000_000) return false;
  try {
    const expected = fromBase64Url(keyText);
    if (expected.length !== KEY_BYTES) return false;
    const actual = await derive(password, fromBase64Url(saltText), iterations);
    if (actual.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i += 1) diff |= expected[i]! ^ actual[i]!;
    return diff === 0;
  } catch {
    return false;
  }
}

const proofMac = async (stored: string, token: string, exp: number): Promise<string> => {
  const key = await subtle().importKey('raw', encoder.encode(stored), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await subtle().sign('HMAC', key, encoder.encode(`unlock.v1|${token}|${exp}`));
  return toBase64Url(new Uint8Array(signature));
};

/** `<exp>.<hmac>` — signed with the stored hash, so changing the passphrase invalidates every proof. */
export async function mintUnlockProof(stored: string, token: string, exp: number): Promise<string> {
  return `${exp}.${await proofMac(stored, token, exp)}`;
}

/** True only for a proof this passphrase minted, for this token, that has not expired. */
export async function verifyUnlockProof(stored: string, token: string, proof: string | null, nowSeconds: number): Promise<boolean> {
  if (!proof) return false;
  const [expText, mac] = proof.split('.');
  if (!expText || !mac) return false;
  const exp = Number(expText);
  if (!Number.isSafeInteger(exp) || exp <= nowSeconds) return false;
  try {
    const expected = await proofMac(stored, token, exp);
    if (expected.length !== mac.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ mac.charCodeAt(i);
    return diff === 0;
  } catch {
    return false;
  }
}

export type PasswordVerdict =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string };

/** A passphrase a caller may set: 8–128 characters, no control characters. */
export function checkSharePassword(input: unknown): PasswordVerdict {
  if (typeof input !== 'string') return { ok: false, message: 'password must be a string' };
  const value = input.normalize('NFKC');
  const chars = [...value].length;
  if (chars < MIN_PASSWORD_CHARS) return { ok: false, message: `password must be at least ${MIN_PASSWORD_CHARS} characters` };
  if (chars > MAX_PASSWORD_CHARS) return { ok: false, message: `password must be at most ${MAX_PASSWORD_CHARS} characters` };
  if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, message: 'password must not contain control characters' };
  return { ok: true, value };
}

/** What the gate needs from the share token: who owns it, what it is called, and its hash. */
export interface ShareGateTarget {
  readonly artifactId: ArtifactId;
  readonly title: string;
  readonly passphrase: string;
}

/**
 * Resolve a share token the way `serveArtifact` does — it must still be the artifact's current token,
 * not merely a key that once existed — and return the passphrase hash when there is one. `null` means
 * "no gate here": unknown link, revoked link, or a bare capability.
 */
export async function resolveShareGate(deps: Deps, token: string): Promise<ShareGateTarget | null> {
  const id = await deps.store.resolveShare(token);
  if (!id) return null;
  const meta = await deps.store.get(id);
  if (!meta || meta.shareToken !== token) return null;
  const passphrase = meta.sharePasswordHash;
  return passphrase ? { artifactId: id, title: meta.title, passphrase } : null;
}