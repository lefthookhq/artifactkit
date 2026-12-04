/**
 * The `assets` capability's rules (ADR 0005, Tier 2): what may be stored for an artifact, how big, and
 * what is checked about the bytes before they are kept. Pure; the store is the `AssetStore` port and
 * the sanitizer for SVG is `svg.ts`.
 *
 * The content-type set is CLOSED and exact: no parameters (`image/png; x=y`), no aliases. A page that
 * picked a file from disk passes `options.type`, so ambiguity is resolved by the page, never guessed
 * here. Everything stored is later served back under the declared type with `nosniff`, so the type
 * recorded is the type served: nothing is inferred from the bytes at serve time.
 *
 * Failure codes follow the contract's vocabulary (`invalid_request`, `too_large`, `unsupported_type`,
 * `quota_or_state`, `rate_limited`). They ride on a `DomainError`'s detail as `assetCode`, so the
 * transport's coarse code (`invalid`, `quota_exceeded`) stays what every adapter already understands.
 */

import { DomainError, type DomainErrorCode } from '../errors.ts';
import { sanitizeSvg } from './svg.ts';

export const MIB = 1024 * 1024;
export const MAX_ASSET_BYTES = 20 * MIB;
export const MAX_SCRIPT_STYLE_BYTES = 16 * MIB;
export const MAX_SVG_BYTES = 2 * MIB;
/** Per-artifact budgets; a deployment may raise or lower them through the assets module options. */
export const DEFAULT_MAX_ASSET_FILES = 500;
export const DEFAULT_MAX_ASSET_BYTES = 256 * MIB;

export type AssetErrorCode =
  | 'invalid_request'
  | 'too_large'
  | 'unsupported_type'
  | 'quota_or_state'
  | 'rate_limited';

export type AssetKind = 'raster' | 'svg' | 'video' | 'pdf' | 'font' | 'data' | 'code';

export interface AssetTypeRule {
  readonly type: string;
  readonly kind: AssetKind;
  readonly maxBytes: number;
}

const rule = (type: string, kind: AssetKind, maxBytes = MAX_ASSET_BYTES): AssetTypeRule => ({ type, kind, maxBytes });

export const ASSET_TYPES: readonly AssetTypeRule[] = [
  rule('image/png', 'raster'),
  rule('image/jpeg', 'raster'),
  rule('image/gif', 'raster'),
  rule('image/webp', 'raster'),
  rule('image/svg+xml', 'svg', MAX_SVG_BYTES),
  rule('video/mp4', 'video'),
  rule('video/webm', 'video'),
  rule('application/pdf', 'pdf'),
  rule('font/woff2', 'font'),
  rule('font/woff', 'font'),
  rule('font/ttf', 'font'),
  rule('font/otf', 'font'),
  rule('text/csv', 'data'),
  rule('text/markdown', 'data'),
  rule('application/json', 'data'),
  rule('text/plain', 'data'),
  rule('text/css', 'code', MAX_SCRIPT_STYLE_BYTES),
  rule('text/javascript', 'code', MAX_SCRIPT_STYLE_BYTES),
];

const BY_TYPE = new Map(ASSET_TYPES.map((r) => [r.type, r]));

/** A 32-character lowercase hex id: opaque, never derived from content or from the name. */
export const ASSET_ID_PATTERN = /^[a-f0-9]{32}$/;

export function assetError(assetCode: AssetErrorCode, message: string, extra: Record<string, unknown> = {}): DomainError {
  const code: DomainErrorCode =
    assetCode === 'quota_or_state' || assetCode === 'too_large' ? 'quota_exceeded' : assetCode === 'rate_limited' ? 'resource_exhausted' : 'invalid';
  return new DomainError(code, message, { assetCode, ...extra });
}

/** The rule for an exact content type, or undefined when it is not in the closed set. */
export const ruleFor = (type: string): AssetTypeRule | undefined => BY_TYPE.get(type);

/**
 * Resolve which type to record. `options.type` wins over `blob.type`; one of them must be present and
 * exactly one of the accepted spellings.
 */
export function resolveUploadType(optionType: unknown, blobType: unknown): AssetTypeRule {
  const chosen = optionType !== undefined && optionType !== null ? optionType : blobType;
  if (typeof chosen !== 'string' || chosen === '') {
    throw assetError('invalid_request', 'The blob has no type; pass options.type, one of: ' + ASSET_TYPES.map((r) => r.type).join(', '));
  }
  const found = BY_TYPE.get(chosen);
  if (!found) {
    const reason = chosen.includes(';') ? 'it carries a parameter (drop ";charset=…")' : 'it is not in the accepted set';
    throw assetError('unsupported_type', `"${chosen}" is refused: ${reason}. Accepted: ${ASSET_TYPES.map((r) => r.type).join(', ')}`);
  }
  return found;
}

/** Cheap pre-flight shared by the page, the chrome and the server: size against the type's cap. */
export function checkSize(rule_: AssetTypeRule, bytes: number): void {
  if (!Number.isFinite(bytes) || bytes <= 0) throw assetError('invalid_request', 'The file is empty');
  if (bytes > rule_.maxBytes) {
    throw assetError('too_large', `${rule_.type} files are capped at ${Math.floor(rule_.maxBytes / MIB)} MiB; this one is ${(bytes / MIB).toFixed(1)} MiB`, {
      maxBytes: rule_.maxBytes,
    });
  }
}

const isBlank = (b: number): boolean => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0c;

/** Does the first non-blank character (after a UTF-8 BOM) open markup? */
export function startsWithMarkup(bytes: Uint8Array): boolean {
  let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (i < bytes.length && isBlank(bytes[i] as number)) i++;
  return bytes[i] === 0x3c;
}

/** UTF-16/32 text, by BOM or by the telltale alternating NULs of ASCII-range content. */
function looksWide(bytes: Uint8Array): boolean {
  const a = bytes[0];
  const b = bytes[1];
  if (a === 0xff && b === 0xfe) return true;
  if (a === 0xfe && b === 0xff) return true;
  if (bytes.length >= 4 && ((bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xfe && bytes[3] === 0xff))) return true;
  if (bytes.length >= 2 && ((a === 0 && b !== 0) || (b === 0 && a !== 0))) return true;
  return false;
}

const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function assertUtf8(bytes: Uint8Array): void {
  if (looksWide(bytes)) throw assetError('invalid_request', 'Text files must be UTF-8; this looks like UTF-16 or UTF-32. Re-encode it before uploading.');
  try {
    DECODER.decode(bytes);
  } catch {
    throw assetError('invalid_request', 'Text files must be valid UTF-8; re-encode the file (a byte-order mark is fine).');
  }
}

/** Control bytes other than tab, newline, carriage return and form feed: not text. */
function hasBinaryControls(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 64 * 1024);
  for (let i = 0; i < n; i++) {
    const c = bytes[i] as number;
    if (c === 0 || (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d && c !== 0x0c) || c === 0x7f) return true;
  }
  return false;
}

export interface InspectedAsset {
  readonly contentType: string;
  /** What to store: the input, or the sanitised re-encoding for SVG. */
  readonly bytes: Uint8Array;
}

/**
 * The authoritative check, run on the server for every upload. Order matters for which error a
 * caller sees: type, then size, then what the bytes are.
 */
export function inspectAsset(input: { readonly type: string; readonly bytes: Uint8Array }): InspectedAsset {
  const type = resolveUploadType(input.type, undefined);
  checkSize(type, input.bytes.length);

  switch (type.kind) {
    case 'svg': {
      assertUtf8(input.bytes);
      // Sanitising re-encodes; what is stored (and counted) is the sanitised file.
      const clean = sanitizeSvg(DECODER.decode(input.bytes));
      const bytes = new TextEncoder().encode(clean);
      checkSize(type, bytes.length);
      return { contentType: type.type, bytes };
    }
    case 'data':
      // The four data types are never inspected beyond being UTF-8: a Markdown file may open with
      // an HTML tag and is stored as given, served as text/markdown and never rendered.
      assertUtf8(input.bytes);
      return { contentType: type.type, bytes: input.bytes };
    case 'code':
      assertUtf8(input.bytes);
      if (startsWithMarkup(input.bytes)) throw assetError('unsupported_type', `${type.type} opens with markup; a stylesheet or script must be plain text`);
      if (hasBinaryControls(input.bytes)) throw assetError('unsupported_type', `${type.type} carries binary content; a stylesheet or script must read as text`);
      return { contentType: type.type, bytes: input.bytes };
    default:
      // Images, video, PDF, fonts: markup under a binary type is refused (only SVG may be markup).
      if (startsWithMarkup(input.bytes)) {
        throw assetError('unsupported_type', `A ${type.type} body that starts with markup is refused; markup is accepted only as image/svg+xml`);
      }
      return { contentType: type.type, bytes: input.bytes };
  }
}

/** An asset id from the id itself or from a url that ends in `/_blob/<id>` (with an optional query). */
export function parseAssetRef(ref: unknown): string {
  if (typeof ref === 'string') {
    if (ASSET_ID_PATTERN.test(ref)) return ref;
    const match = /^(?:https?:\/\/[^/]+)?\/_blob\/([a-f0-9]{32})(?:[?#].*)?$/.exec(ref);
    if (match?.[1]) return match[1];
  }
  throw assetError('invalid_request', 'delete takes an asset id (32 lowercase hex characters) or the url upload/list returned');
}

/** `/_blob/<id>` is the one root-relative path the host serves; it resolves from every page. */
export const blobPath = (id: string): string => `/_blob/${id}`;

/**
 * Every asset id a JSON value points at: a 32-hex string, or a string containing `/_blob/<id>`.
 * Bounded (depth, nodes) because it runs over documents the page wrote. This is the building block
 * for orphan pruning: a deployment collects the ids its `db` documents hold and prunes the rest.
 */
export function referencedAssetIds(value: unknown, into: Set<string> = new Set(), budget = { nodes: 200_000 }, depth = 0): Set<string> {
  if (depth > 64 || budget.nodes-- <= 0) return into;
  if (typeof value === 'string') {
    if (ASSET_ID_PATTERN.test(value)) into.add(value);
    else if (value.includes('/_blob/')) for (const m of value.matchAll(/\/_blob\/([a-f0-9]{32})/g)) into.add(m[1] as string);
  } else if (Array.isArray(value)) {
    for (const item of value) referencedAssetIds(item, into, budget, depth + 1);
  } else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) referencedAssetIds(item, into, budget, depth + 1);
  }
  return into;
}
