/**
 * Strict base64 for the capability channel. Bytes cross the JSON `cap` route as base64, and the
 * decoder is the first thing an untrusted string meets, so it is written to refuse rather than
 * forgive: only the standard alphabet, correct padding, no whitespace, and a length ceiling checked
 * BEFORE any buffer is allocated. Pure and allocation-bounded; it does not use `Buffer` or `atob`
 * so it runs unchanged in a Worker, a browser and Node.
 */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) LOOKUP[ALPHABET.charCodeAt(i)] = i;

/** Bytes that `length` base64 characters can at most decode to. */
export const maxDecodedBytes = (length: number): number => Math.floor(length / 4) * 3;

/** Base64 characters needed for `bytes` bytes (with padding). */
export const encodedLength = (bytes: number): number => Math.ceil(bytes / 3) * 4;

/** Decode strict base64, or return null when it is not. `maxBytes` is enforced before allocating. */
export function decodeBase64(input: unknown, maxBytes: number): Uint8Array | null {
  if (typeof input !== 'string') return null;
  const n = input.length;
  if (n === 0 || n % 4 !== 0) return null;
  if (maxDecodedBytes(n) > maxBytes + 2) return null;
  let pad = 0;
  if (input.charCodeAt(n - 1) === 61) pad = input.charCodeAt(n - 2) === 61 ? 2 : 1;
  const size = (n / 4) * 3 - pad;
  if (size > maxBytes) return null;
  const out = new Uint8Array(size);
  let o = 0;
  for (let i = 0; i < n; i += 4) {
    const last = i + 4 === n;
    let acc = 0;
    let bits = 0;
    for (let j = 0; j < 4; j++) {
      const code = input.charCodeAt(i + j);
      if (code === 61 && last && j >= 4 - pad) {
        acc <<= 6;
        continue;
      }
      const v = code < 128 ? (LOOKUP[code] as number) : -1;
      if (v < 0) return null;
      acc = (acc << 6) | v;
      bits += 6;
    }
    const bytes = bits / 8;
    if (bytes >= 1) out[o++] = (acc >> 16) & 0xff;
    if (bytes >= 2) out[o++] = (acc >> 8) & 0xff;
    if (bytes >= 3) out[o++] = acc & 0xff;
  }
  return out;
}

export function encodeBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] as number;
    const b = i + 1 < bytes.length ? (bytes[i + 1] as number) : 0;
    const c = i + 2 < bytes.length ? (bytes[i + 2] as number) : 0;
    const n = (a << 16) | (b << 8) | c;
    parts.push(
      ALPHABET[(n >> 18) & 63] as string,
      ALPHABET[(n >> 12) & 63] as string,
      i + 1 < bytes.length ? (ALPHABET[(n >> 6) & 63] as string) : '=',
      i + 2 < bytes.length ? (ALPHABET[n & 63] as string) : '=',
    );
    // Flush in slices so a 20 MiB file never builds a 27M-element array of one-character strings.
    if (parts.length >= 32768) {
      const joined = parts.join('');
      parts.length = 0;
      parts.push(joined);
    }
  }
  return parts.join('');
}
