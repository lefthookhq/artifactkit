/**
 * Read-only access to a tree of files, as a port (ADR 0005, `files`). A page declares
 * `files: {source: "<name>"}`; the host registers sources by name and says, per source, who may read it.
 *
 * A source is READ-ONLY by construction: there is no write, delete, rename or mkdir on this interface
 * and none may be added. Paths are the strings `parseSourcePath` accepted (relative, `/`-separated, no
 * `..`), and every adapter must still defend its own boundary: reject what escapes its root and never
 * follow a link out of it. Errors are `fileError(...)` so every adapter fails in the contract's words.
 *
 * `download` is a PREFLIGHT, not a byte stream: it applies the download rules (no programs, size cap)
 * and returns what the viewer's save dialog shows. The bytes then travel through `read` in ranges, driven
 * by the viewer's chrome, which is also what lets the chrome notice a file that changed mid-save.
 */

import type { Level } from '../domain/level/level.ts';
import type { Principal } from '../domain/principal.ts';

export interface FileEntry {
  /** Path inside the source; passed back verbatim to the other methods. */
  readonly path: string;
  readonly isDirectory: boolean;
  /** Bytes; 0 for a folder. */
  readonly size: number;
  readonly createdAt?: string;
}

export interface FileListOptions {
  readonly path?: string;
  readonly recursive?: boolean;
  readonly cursor?: string;
}

export interface FileListResult {
  readonly entries: FileEntry[];
  readonly cursor?: string;
}

export interface FileReadOptions {
  readonly offset?: number;
  readonly length?: number;
}

export interface FileReadResult {
  readonly bytes: Uint8Array;
  /** Size of the whole file. */
  readonly size: number;
  /** Opaque; differs once the file's contents change. */
  readonly revision: string;
}

export interface FileDownloadOffer {
  /** The name the save dialog shows (the last path segment). */
  readonly name: string;
  readonly size: number;
  readonly revision: string;
}

export interface FileSourceCapabilities {
  /** Always true: the port has no write verbs. Declared so a deployment's audit can read it. */
  readonly readOnly: true;
  /** Does a `revision` change exactly when contents change (git: the blob id), or only when metadata does (mtime)? */
  readonly contentAddressedRevisions: boolean;
  /** Does the source report when files were created? */
  readonly reportsCreatedAt: boolean;
  /** Largest file `read` will serve in one call; the 25 MiB contract cap applies on top. */
  readonly maxReadBytes: number;
}

export interface FileSource {
  readonly capabilities: FileSourceCapabilities;
  list(options?: FileListOptions): Promise<FileListResult>;
  read(path: string, options?: FileReadOptions): Promise<FileReadResult>;
  download(path: string): Promise<FileDownloadOffer>;
}

/** Is this viewer (or this publisher) allowed to read this source? Decided by the host, per source. */
export interface FileAccessRequest {
  readonly source: string;
  /** Null for an anonymous visitor; such a visitor is never authorised by the reference authorizers. */
  readonly principal: Principal | null;
  /** The viewer's level on the declaring artifact, when there is one. */
  readonly level: Level | null;
  readonly artifactId?: string;
}

export interface FileAuthorizer {
  canRead(request: FileAccessRequest): Promise<boolean>;
}

export interface RegisteredFileSource {
  readonly source: FileSource;
  readonly authorizer: FileAuthorizer;
}

/** The sources a host registered, by name. A page can only name one of these. */
export interface FileSourceRegistry {
  names(): readonly string[];
  get(name: string): RegisteredFileSource | undefined;
}
