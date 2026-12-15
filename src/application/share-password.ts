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

/**
 * A password hash format. A host whose stored hashes use another algorithm supplies one of these;
 * the stored value names its own format by `prefix`, so several can verify side by side.
 *
 * Contract: `hash` returns a string that starts with `prefix`; `verify` is constant-time in the
 * secret, returns `false` (never throws) for a stored value it cannot parse, and never logs either
 * argument. `needsRehash` is advisory and only consulted after a successful verify.
 */
export interface SharePasswordHasher {
  /** What this hasher writes and recognises at the start of a stored value, e.g. `argon2id$`. */
  readonly prefix: string;
  hash(password: string): Promise<string>;
  verify(password: string, stored: string): Promise<boolean>;
  /** Optional: true when this stored value should be rewritten with the current hasher. */
  needsRehash?(stored: string): boolean;
}

/** Constant-time comparison of two byte strings; a length difference is the only early exit. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** The built-in format: `pbkdf2-sha256$<iterations>$<salt>$<key>`, all base64url apart from the round count. */
export const pbkdf2Hasher: SharePasswordHasher = {
  prefix: PREFIX,
  async hash(password) {
    const salt = new Uint8Array(SALT_BYTES);
    globalThis.crypto.getRandomValues(salt);
    const key = await derive(password, salt, PBKDF2_ITERATIONS);
    return `${PREFIX}${PBKDF2_ITERATIONS}$${toBase64Url(salt)}$${toBase64Url(key)}`;
  },
  async verify(password, stored) {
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
      return constantTimeEqual(actual, expected);
    } catch {
      return false;
    }
  },
};

/** What a host may configure; both optional, so a bare `Deps` is the built-in PBKDF2 alone. */
export interface SharePasswordConfig {
  /** Writes every new hash. Default: `pbkdf2Hasher`. */
  readonly passwordHasher?: SharePasswordHasher | undefined;
  /** Extra formats that may verify (the built-in PBKDF2 and `passwordHasher` always can). */
  readonly passwordHashers?: readonly SharePasswordHasher[] | undefined;
}

interface Resolved {
  readonly current: SharePasswordHasher;
  readonly accepted: readonly SharePasswordHasher[];
}

/**
 * Validate and order the configured hashers: current first, then the accepted ones, then the built-in.
 * Throws on a malformed configuration (empty prefix, two hashers sharing a prefix) so a host finds out
 * at construction, not on the first visitor.
 */
export function resolveSharePasswordHashers(config: SharePasswordConfig = {}): Resolved {
  const current = config.passwordHasher ?? pbkdf2Hasher;
  const all = [current, ...(config.passwordHashers ?? []), pbkdf2Hasher];
  const seen = new Map<string, SharePasswordHasher>();
  for (const hasher of all) {
    if (typeof hasher?.prefix !== 'string' || hasher.prefix.length === 0) throw new TypeError('A share password hasher needs a non-empty prefix');
    const earlier = seen.get(hasher.prefix);
    if (earlier && earlier !== hasher) throw new TypeError(`Two share password hashers claim the prefix ${JSON.stringify(hasher.prefix)}`);
    seen.set(hasher.prefix, hasher);
  }
  // Longest prefix first, so a prefix that happens to start another still picks the more specific one.
  const accepted = [...seen.values()].sort((x, y) => y.prefix.length - x.prefix.length);
  return { current, accepted };
}

/** Hash with the current hasher. The result must carry its prefix, or it could never verify again. */
export async function hashSharePassword(password: string, config?: SharePasswordConfig): Promise<string> {
  const { current } = resolveSharePasswordHashers(config);
  // Every format sees the same NFKC form `checkSharePassword` returns, so set and verify always agree.
  const stored = await current.hash(password.normalize('NFKC'));
  if (typeof stored !== 'string' || !stored.startsWith(current.prefix)) {
    throw new TypeError('A share password hasher must return a value that starts with its prefix');
  }
  return stored;
}

function hasherFor(stored: string, config?: SharePasswordConfig): SharePasswordHasher | null {
  return resolveSharePasswordHashers(config).accepted.find((h) => stored.startsWith(h.prefix)) ?? null;
}

/**
 * Verify against whichever configured format the stored value names. A value with an unknown prefix
 * fails closed, and so does a hasher that throws or answers anything but exactly `true`.
 */
export async function verifySharePassword(password: string, stored: string, config?: SharePasswordConfig): Promise<boolean> {
  const hasher = hasherFor(stored, config);
  if (!hasher) return false;
  try {
    return (await hasher.verify(password.normalize('NFKC'), stored)) === true;
  } catch {
    return false;
  }
}

/** True when a successful verify of `stored` should be followed by a rewrite with the current hasher. */
export function shareHashIsStale(stored: string, config?: SharePasswordConfig): boolean {
  const { current } = resolveSharePasswordHashers(config);
  const hasher = hasherFor(stored, config);
  if (!hasher) return false;
  try {
    const answer = hasher.needsRehash?.(stored);
    return answer === undefined ? hasher !== current : answer === true;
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
    return constantTimeEqual(encoder.encode(expected), encoder.encode(mac));
  } catch {
    return false;
  }
}

export type PasswordVerdict =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string };

/** A passphrase a caller may set: 4–128 characters, no control characters. */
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

/**
 * What a host hears when a visitor's passphrase verified against a stale format. The kit never writes
 * it: a serving path may be read-only. A host that wants rehash-on-verify installs
 * `Deps.onSharePasswordStale` and does its own write (for example `protectShare` through its own use case).
 */
export interface SharePasswordStale {
  readonly artifactId: ArtifactId;
  /** The stored value that verified, so a host can write conditionally (compare-and-set). */
  readonly previous: string;
  /** The same passphrase hashed by the current hasher. */
  readonly replacement: string;
}

/**
 * The visitor-facing check: verify, and when it passes against a stale hash tell the host (if it opted
 * in). The callback is best-effort and never changes the answer. On success the result names the hash
 * the unlock proof must be keyed by: the one now stored (the callback may have replaced it, and a proof
 * is an HMAC of the stored string), or the previous one when nothing was rewritten.
 */
export async function verifyShareGatePassword(
  deps: Deps,
  target: ShareGateTarget,
  password: string,
): Promise<{ readonly ok: false } | { readonly ok: true; readonly passphrase: string }> {
  if (!(await verifySharePassword(password, target.passphrase, deps))) return { ok: false };
  // The hook runs on every good verify (a host may count stale hashes); only a callback writes anything.
  const stale = shareHashIsStale(target.passphrase, deps);
  const notify = deps.onSharePasswordStale;
  if (!notify || !stale) return { ok: true, passphrase: target.passphrase };
  try {
    await notify({ artifactId: target.artifactId, previous: target.passphrase, replacement: await hashSharePassword(password, deps) });
  } catch {
    /* A failed rewrite must not lock out a reader who typed the right passphrase. */
  }
  try {
    const now = (await deps.store.get(target.artifactId))?.sharePasswordHash;
    if (!now || now === target.passphrase) return { ok: true, passphrase: target.passphrase };
    // The stored hash moved while the callback ran: the host's rewrite, or the owner changing the
    // passphrase. A proof is only ever minted for a hash this visitor's passphrase actually verifies.
    return (await verifySharePassword(password, now, deps)) ? { ok: true, passphrase: now } : { ok: false };
  } catch {
    return { ok: true, passphrase: target.passphrase };
  }
}
