/**
 * TokenSigner on WebCrypto: works in Workers, Deno, Bun and Node 18+ without `node:crypto`.
 * Use this instead of the node adapter when the deployment is an edge runtime.
 */

import type { IdSource, TokenSigner } from '../../ports/index.ts';
import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import type { ThreadId } from '../../domain/comment/thread.ts';

const encoder = new TextEncoder();
const BASE36 = '0123456789abcdefghijklmnopqrstuvwxyz';

/** IdSource on WebCrypto only, for edge runtimes where `node:crypto` is unavailable. */
export const webIds: IdSource = {
  artifactId: () => `art_${randomBase36(16)}` as ArtifactId,
  threadId: () => `thr_${randomBase36(16)}` as ThreadId,
  shareToken: () => randomBase36(43),
};

function randomBase36(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (const byte of bytes) out += BASE36[byte % 36];
  return out;
}

function b64url(bytes: ArrayBuffer): string {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function webCryptoSigner(secret: string): Promise<TokenSigner> {
  if (secret.length < 16) throw new Error('A view-token secret needs at least 16 characters');
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );

  return {
    sign: async (payload) => `${payload}.${b64url(await crypto.subtle.sign('HMAC', key, encoder.encode(payload)))}`,
    verify: async (payload, token) => {
      const raw = token.replace(/-/g, '+').replace(/_/g, '/');
      const padded = raw + '='.repeat((4 - (raw.length % 4)) % 4);
      const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
      // crypto.subtle.verify compares in constant time.
      return crypto.subtle.verify('HMAC', key, bytes, encoder.encode(payload));
    },
  };
}
