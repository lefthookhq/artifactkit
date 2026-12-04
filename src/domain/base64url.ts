/**
 * UTF-8 text <-> unpadded base64url, on web-standard globals only (TextEncoder, btoa, atob).
 *
 * Node's `Buffer` does not exist in WebCrypto runtimes such as Workers, so anything that runs in
 * the shared core must not reach for it. The output is byte-identical to
 * `Buffer.from(text).toString('base64url')`, so tokens minted before this existed still verify.
 */

export function encodeBase64Url(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Throws on input that is not base64url, so callers can treat a bad token as a rejected one. */
export function decodeBase64Url(encoded: string): string {
  const raw = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(raw + '='.repeat((4 - (raw.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}
