/**
 * `downloads`: a page offers a generated file, the viewer confirms, the chrome saves it. The page never
 * downloads on its own. These are the rules the chrome applies before it even asks.
 */


export const MAX_FILENAME_BYTES = 240;
/** The extensions Claude's runtime offers. Anything else is refused rather than guessed at. */
export const ALLOWED_EXTENSIONS: readonly string[] = [
  'gif', 'png', 'jpg', 'jpeg', 'webp', 'mp4', 'webm', 'txt', 'json', 'md',
  'docx', 'pptx', 'epub', 'csv', 'ttf', 'html', 'svg', 'pdf', 'xlsx', 'zip',
];
/** A save is confirmed by a person, but a runaway page should not be able to ask for gigabytes. */
export const DEFAULT_MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export class DownloadsRefusal extends Error {
  readonly code: 'bad_request' | 'rejected_extension' | 'too_large';
  constructor(code: DownloadsRefusal['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/** Drop invisible and path characters, collapse whitespace, cap at 240 UTF-8 bytes keeping the extension. */
export function sanitizeFilename(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > 512) {
    throw new DownloadsRefusal('bad_request', 'filename is a string of 1-512 characters');
  }
  let name = input
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁠-⁤﻿]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  if (name === '') throw new DownloadsRefusal('bad_request', 'filename is empty after sanitising');
  const enc = new TextEncoder();
  if (enc.encode(name).length > MAX_FILENAME_BYTES) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot) : '';
    let stem = dot > 0 ? name.slice(0, dot) : name;
    while (enc.encode(stem + ext).length > MAX_FILENAME_BYTES) stem = stem.slice(0, -1);
    name = stem + ext;
  }
  return name;
}

export function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

export function checkDownload(input: { filename: unknown; bytes: number }, maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES): { filename: string } {
  const filename = sanitizeFilename(input.filename);
  const ext = extensionOf(filename);
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    throw new DownloadsRefusal('rejected_extension', `.${ext || '(none)'} is not offered; allowed: ${ALLOWED_EXTENSIONS.join(' ')}`);
  }
  if (!Number.isFinite(input.bytes) || input.bytes <= 0) throw new DownloadsRefusal('bad_request', 'data is empty');
  if (input.bytes > maxBytes) throw new DownloadsRefusal('too_large', `the file is over ${maxBytes} bytes`);
  return { filename };
}

