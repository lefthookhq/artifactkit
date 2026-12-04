/**
 * `files`: read-only list / read / download of a host-registered file source, as the viewer
 * (ADR 0005, Tier 2).
 *
 *   list     { path?, recursive?, cursor? } -> { entries, cursor? }
 *   read     { path, offset?, length? }     -> { data: base64, size, revision }
 *   download { path }                       -> { name, size, revision }     (preflight; see `ports/file-source`)
 *
 * Order of checks, each failing the same way so nothing can be probed:
 *  1. the page declared `files` (the service did that);
 *  2. the declared source is registered on this host;
 *  3. the host's authorizer says THIS viewer may read it.
 * Any "no" is `not_found`. Never a prompt, never a different message for "no such source" and "not
 * allowed". The adapter then decides about the path itself.
 *
 * The page never names a source on a call: it can only reach the one it declared, so a page cannot ask
 * for a different source by changing a string.
 */

import { encodeBase64 } from '../../domain/assets/base64.ts';
import { invalid } from '../../domain/errors.ts';
import { fileError, notFoundFile } from '../../domain/files/errors.ts';
import { MAX_DOWNLOAD_BYTES, MAX_READ_BYTES } from '../../domain/files/limits.ts';
import type { FileSource } from '../../ports/index.ts';
import type { CapabilityContext, CapabilityModule } from './types.ts';

/** The source this page declared, if the host registered it AND this viewer may read it. Else `not_found`. */
async function sourceFor(ctx: CapabilityContext): Promise<FileSource> {
  const name = typeof ctx.config.source === 'string' ? ctx.config.source : '';
  const entry = ctx.deps.caps?.files?.get(name);
  if (!entry) throw notFoundFile();
  let allowed = false;
  try {
    allowed = await entry.authorizer.canRead({ source: name, principal: ctx.principal, level: ctx.level, artifactId: ctx.artifactId });
  } catch {
    allowed = false; // a failing authorizer fails closed, and looks the same as "no"
  }
  if (!allowed) throw notFoundFile();
  return entry.source;
}

const optionalString = (value: unknown, name: string, max: number): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > max) throw fileError('bad_request', `${name} is a string of at most ${max} characters`);
  return value;
};

const requiredPath = (value: unknown): string => {
  if (typeof value !== 'string' || value === '') throw fileError('bad_request', 'path is a non-empty string');
  return value;
};

export const filesModule: CapabilityModule = {
  name: 'files',
  async call(ctx, op, args) {
    switch (op) {
      case 'list': {
        const source = await sourceFor(ctx);
        const path = optionalString(args.path, 'path', 1024);
        const cursor = optionalString(args.cursor, 'cursor', 4096);
        if (args.recursive !== undefined && typeof args.recursive !== 'boolean') throw fileError('bad_request', 'recursive is true or false');
        const listed = await source.list({
          ...(path === undefined ? {} : { path }),
          ...(args.recursive === undefined ? {} : { recursive: args.recursive }),
          ...(cursor === undefined ? {} : { cursor }),
        });
        return {
          entries: listed.entries.map((e) => ({ path: e.path, isDirectory: e.isDirectory, size: e.size, ...(e.createdAt ? { createdAt: e.createdAt } : {}) })),
          ...(listed.cursor ? { cursor: listed.cursor } : {}),
        };
      }
      case 'read': {
        const source = await sourceFor(ctx);
        const path = requiredPath(args.path);
        const read = await source.read(path, {
          ...(args.offset === undefined ? {} : { offset: args.offset as number }),
          ...(args.length === undefined ? {} : { length: args.length as number }),
        });
        // An adapter that returns more than the contract allows is a bug, not something to pass on.
        if (read.bytes.length > MAX_READ_BYTES) throw fileError('too_large', 'the source returned more than 25 MiB for one read');
        return { data: read.bytes.length === 0 ? '' : encodeBase64(read.bytes), size: read.size, revision: read.revision };
      }
      case 'download': {
        const source = await sourceFor(ctx);
        const offer = await source.download(requiredPath(args.path));
        if (offer.size > MAX_DOWNLOAD_BYTES) throw fileError('too_large', 'the file is over 512 MiB, the download limit');
        return { name: offer.name, size: offer.size, revision: offer.revision };
      }
      default:
        throw invalid(`files has no operation "${op}"`);
    }
  },
};
