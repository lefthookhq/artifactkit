/**
 * The page-side `files` namespace (`await claude.use("files")`), over the capability channel.
 *
 *   list({ path?, recursive?, cursor? }) -> { entries, cursor? }
 *   read(path, { offset?, length? })     -> { bytes, size, revision }
 *   download(path)                       -> { status: 'saved' }
 *   asSampleTools()                      -> [list_project_files, read_project_file]
 *
 * The page never names a source: it can only reach the one its manifest declared, enforced on the
 * server. A viewer who may not read that source gets `not_found` from every call.
 *
 * Bytes cross the channel as base64 and are decoded here into a Uint8Array. `download` is completed by
 * the chrome (confirmation, range reads, save); the page never receives the bytes.
 *
 * `asSampleTools()` returns plain descriptors in the shape `sample` accepts; the `sample` capability
 * itself is not part of this namespace. `read_project_file` returns text (about 12 KB per call) and
 * says so when a file is binary instead of returning garbage.
 */

import { decodeBase64 } from '../../domain/assets/base64.ts';
import { DomainError } from '../../domain/errors.ts';
import { MAX_READ_BYTES, SAMPLE_READ_BYTES } from '../../domain/files/limits.ts';
import type { CapBridge } from '../cap-bridge.ts';

export type FilesErrorCode =
  | 'not_found' | 'not_granted' | 'changed' | 'rate_limited' | 'too_large' | 'declined' | 'bad_request' | 'unavailable'
  | 'capability_disabled' | 'capability_removed' | 'transform_error';

const CODES = new Set<string>([
  'not_found', 'not_granted', 'changed', 'rate_limited', 'too_large', 'declined', 'bad_request', 'unavailable',
  'capability_disabled', 'capability_removed', 'transform_error',
]);

export interface FilesFailure {
  code: FilesErrorCode;
  message: string;
  retryAfterMs?: number;
}

export function filesFailure(error: unknown): FilesFailure {
  const e = error as { code?: unknown; message?: unknown; detail?: unknown } | null;
  const message = typeof e?.message === 'string' ? e.message : 'The file call failed';
  const detail = (error instanceof DomainError ? error.detail : e?.detail) as { fileCode?: unknown; retryAfterMs?: unknown } | undefined;
  const retry = typeof detail?.retryAfterMs === 'number' ? { retryAfterMs: detail.retryAfterMs } : {};
  if (typeof detail?.fileCode === 'string' && CODES.has(detail.fileCode)) return { code: detail.fileCode as FilesErrorCode, message, ...retry };
  const code = typeof e?.code === 'string' ? e.code : '';
  if (CODES.has(code)) return { code: code as FilesErrorCode, message, ...retry };
  const mapped: FilesErrorCode =
    code === 'not_found' || code === 'forbidden' ? 'not_found'
    : code === 'invalid' ? 'bad_request'
    : code === 'conflict' ? 'changed'
    : code === 'quota_exceeded' ? 'too_large'
    : code === 'resource_exhausted' ? 'rate_limited'
    : 'unavailable';
  return { code: mapped, message, ...retry };
}

/** A download waits on a person's decision and on range reads of up to 512 MiB. */
const DOWNLOAD_WAIT_MS = 10 * 60_000;
const READ_WAIT_MS = 60_000;

export interface FilesEntry { path: string; isDirectory: boolean; size: number; createdAt?: string }

export interface FilesSampleTool {
  name: string;
  description: string;
  inputSchema?: { type: 'object'; properties?: { [name: string]: unknown }; required?: string[]; [keyword: string]: unknown };
  execute(input: { [name: string]: unknown }, context: { signal: AbortSignal }): unknown;
}

export function createFilesNamespace(bridge: CapBridge) {
  const call = async (op: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown> => {
    try {
      return await bridge.call('files', op, args, timeoutMs === undefined ? undefined : { timeoutMs });
    } catch (error) {
      throw filesFailure(error);
    }
  };

  const list = async (options?: { path?: string; recursive?: boolean; cursor?: string }): Promise<{ entries: FilesEntry[]; cursor?: string }> =>
    (await call('list', { ...(options?.path === undefined ? {} : { path: options.path }), ...(options?.recursive === undefined ? {} : { recursive: options.recursive }), ...(options?.cursor === undefined ? {} : { cursor: options.cursor }) })) as { entries: FilesEntry[]; cursor?: string };

  const read = async (path: string, options?: { offset?: number; length?: number }): Promise<{ bytes: Uint8Array; size: number; revision: string }> => {
    const wire = (await call('read', { path, ...(options?.offset === undefined ? {} : { offset: options.offset }), ...(options?.length === undefined ? {} : { length: options.length }) }, READ_WAIT_MS)) as { data: string; size: number; revision: string };
    const bytes = wire.data === '' ? new Uint8Array(0) : decodeBase64(wire.data, MAX_READ_BYTES);
    if (!bytes) throw filesFailure({ code: 'unavailable', message: 'The host returned bytes that could not be decoded' });
    return { bytes, size: wire.size, revision: wire.revision };
  };

  const download = async (path: string): Promise<{ status: 'saved' }> => {
    if (typeof path !== 'string' || path === '') throw filesFailure({ code: 'bad_request', message: 'path is a non-empty string' });
    return (await call('download', { path }, DOWNLOAD_WAIT_MS)) as { status: 'saved' };
  };

  const asSampleTools = async (): Promise<FilesSampleTool[]> => [
    {
      name: 'list_project_files',
      description: 'List the files and folders in the project. Give a folder path to look inside it; leave it out for the top level. Results are paged: pass the returned cursor to get more.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Folder to list, as returned in an earlier entry. Omit for the top level.' },
          recursive: { type: 'boolean', description: 'Include everything below the folder.' },
          cursor: { type: 'string', description: 'The cursor from the previous page.' },
        },
      },
      async execute(input, context) {
        if (context.signal.aborted) throw filesFailure({ code: 'unavailable', message: 'aborted' });
        return list({
          ...(typeof input.path === 'string' ? { path: input.path } : {}),
          ...(typeof input.recursive === 'boolean' ? { recursive: input.recursive } : {}),
          ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
        });
      },
    },
    {
      name: 'read_project_file',
      description: `Read a text file from the project, up to ${SAMPLE_READ_BYTES} bytes per call. For a longer file pass offset (the next byte to read).`,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path, as returned by list_project_files.' },
          offset: { type: 'number', description: 'First byte to read; default 0.' },
        },
        required: ['path'],
      },
      async execute(input, context) {
        if (context.signal.aborted) throw filesFailure({ code: 'unavailable', message: 'aborted' });
        if (typeof input.path !== 'string') throw filesFailure({ code: 'bad_request', message: 'path is required' });
        const offset = typeof input.offset === 'number' && Number.isInteger(input.offset) && input.offset >= 0 ? input.offset : 0;
        const got = await read(input.path, { offset, length: SAMPLE_READ_BYTES });
        if (got.bytes.includes(0)) return { path: input.path, size: got.size, error: 'This looks like a binary file; only text files can be read.' };
        const end = offset + got.bytes.length;
        // A window can cut a multi-byte character; decoding leniently and trimming a trailing U+FFFD keeps the text clean.
        let text = new TextDecoder('utf-8').decode(got.bytes);
        if (end < got.size && text.endsWith('�')) text = text.slice(0, -1);
        return { path: input.path, size: got.size, offset, text, truncated: end < got.size, ...(end < got.size ? { nextOffset: end } : {}) };
      },
    },
  ];

  return Object.freeze({ list, read, download, asSampleTools });
}
