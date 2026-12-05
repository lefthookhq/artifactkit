/**
 * The artifact side of the capability runtime (ADR 0007): installs `window.claude = { use }` so a page
 * written for Claude's published-artifact runtime runs here unchanged, and `window.storage` as an alias
 * of the older `artifactkit.storage`.
 *
 *   const db = await claude.use('db');
 *   if (!db) return renderWithoutDb();            // design for absence, as the contract says
 *   db.collection('roles').onSnapshot(render);
 *
 * `use(name)` resolves a FROZEN namespace, or `null` when the capability is not declared, not granted
 * at this level, not served by this kit, or the chrome never answered (10 s). Those cases are
 * deliberately indistinguishable. An unknown name is `null` too, with no stable promise identity; a
 * served one is memoised so every `use("db")` yields the same promise object.
 *
 * Everything here is page code with no network and no credential: each call is a message to the
 * chrome over `artifactkit.cap` (see `cap-bridge.ts`), and permission is decided on the server.
 * Each namespace is a standalone factory so the contract typecheck (`scripts/check-contract.ts`) can
 * hold it against Anthropic's published typings.
 */

import { describeCapability } from '../domain/capability/registry.ts';
import { checkDownload, DownloadsRefusal } from '../domain/downloads/downloads.ts';
import { collectionSegments, docSegments } from '../domain/db/path.ts';
import { avatarFor, colorFor } from '../domain/user/profile.ts';
import { DomainError } from '../domain/errors.ts';
import { createAssetsNamespace } from './namespaces/assets.ts';
import { createFilesNamespace } from './namespaces/files.ts';
import { installCapabilityBridge, capError, type CapBridge, type CapBridgeOptions } from './cap-bridge.ts';
import type { ArtifactStorage, StateRead, StateSummary } from './bridge.ts';
import { createRoomNamespace } from './namespaces/room.ts';
import { createSampleNamespace } from './namespaces/sample.ts';
import { createMcpNamespace } from './namespaces/mcp.ts';
import { createDictationNamespace, dictationOffered } from './namespaces/dictation.ts';

type Dict = Record<string, unknown>;
type Failure = { code: string; message: string };

const fail = (code: string, message: string): Failure => ({ code, message });
const asFailure = (error: unknown): { code: string; message: string; detail?: Dict } => {
  const e = error as { code?: unknown; message?: unknown; detail?: Dict } | null;
  return {
    code: typeof e?.code === 'string' ? e.code : 'unavailable',
    message: typeof e?.message === 'string' ? e.message : 'The call failed',
    ...(e?.detail ? { detail: e.detail } : {}),
  };
};

/* ── user ─────────────────────────────────────────────────────────────── */

export function createUserNamespace(bridge: CapBridge) {
  /** Never rejects: an unreachable chrome and "not available" are the same answer by contract. */
  const read = async <T>(op: string, args: Dict, fallback: T): Promise<T> => {
    try {
      return ((await bridge.call('user', op, args)) ?? fallback) as T;
    } catch {
      return fallback;
    }
  };
  const unresolved = (id: string) => {
    const color = colorFor(id);
    return { id, name: '', avatarUrl: avatarFor('', color), color, email: null, isMe: false, guest: false };
  };
  return Object.freeze({
    isOwner: () => read<boolean>('isOwner', {}, false),
    canEdit: () => read<boolean>('canEdit', {}, false),
    can: async (capability: string): Promise<boolean | null> => {
      try {
        const answer = await bridge.call('user', 'can', { name: capability });
        return typeof answer === 'boolean' ? answer : null;
      } catch {
        return null;
      }
    },
    me: () =>
      read('me', {}, {
        id: null,
        name: '',
        avatarUrl: avatarFor('', colorFor('anonymous')),
        color: colorFor('anonymous'),
        email: null,
        isOwner: false,
        canEdit: false,
      }),
    id: () => read<string | null>('id', {}, null),
    profiles: async (ids: readonly string[] | string) => {
      const list = typeof ids === 'string' ? [ids] : [...new Set(ids)];
      const fallback = Object.fromEntries(list.map((id) => [id, unresolved(id)]));
      const got = await read<Record<string, ReturnType<typeof unresolved>>>('profiles', { ids: list }, fallback);
      // Keys are EXACTLY the unique ids passed: nothing added, nothing dropped.
      return Object.fromEntries(list.map((id) => [id, got[id] ?? unresolved(id)]));
    },
    name: () => read<string>('name', {}, ''),
    avatarUrl: () => read<string | null>('avatarUrl', {}, null),
    search: (query: string) => read<ReturnType<typeof unresolved>[]>('search', { query }, []),
    email: () => read<string | null>('email', {}, null),
  });
}

/* ── db ───────────────────────────────────────────────────────────────── */

type DbErrorCode =
  | 'invalid_argument' | 'resource_exhausted' | 'quota_exceeded' | 'unavailable' | 'revoked'
  | 'not_granted' | 'capability_disabled' | 'capability_removed' | 'transform_error';

const DB_CODES = new Set<string>(['invalid_argument', 'resource_exhausted', 'quota_exceeded', 'unavailable', 'revoked', 'not_granted', 'capability_disabled', 'capability_removed', 'transform_error']);

/** The kit's own codes onto Claude's db vocabulary. Unknown codes are `unavailable`, as the contract says. */
function dbError(error: unknown): { code: DbErrorCode; message: string } {
  const f = asFailure(error);
  if (DB_CODES.has(f.code)) return { code: f.code as DbErrorCode, message: f.message };
  const mapped: DbErrorCode =
    f.code === 'invalid' || f.code === 'forbidden' || f.code === 'not_found' || f.code === 'conflict' || f.code === 'unsupported' ? 'invalid_argument' : 'unavailable';
  return { code: mapped, message: f.message };
}

interface WireDoc { id: string; path: string; exists: boolean; data?: Dict; version?: number }
interface WireQuery { docs: WireDoc[] }

const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

const META = Object.freeze({ fromCache: false, hasPendingWrites: false });

function randomId(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(20);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

/** A path that breaks the grammar is a programming error, so it throws synchronously, like Claude's builders. */
function checked<T>(build: () => T): T {
  try {
    return build();
  } catch (error) {
    if (error instanceof DomainError) throw new TypeError(error.message);
    throw error;
  }
}

export function createDbNamespace(bridge: CapBridge, live = false) {
  const call = async (op: string, args: Dict): Promise<unknown> => {
    try {
      return await bridge.call('db', op, args);
    } catch (error) {
      throw dbError(error);
    }
  };

  /** One delivered document snapshot. Reused as-is when its version did not change, so `===` works. */
  const docSnapshot = (wire: WireDoc, cache: Map<string, { version: number | undefined; snap: ReturnType<typeof makeSnap> }>) => {
    const hit = cache.get(wire.path);
    if (hit && hit.version === wire.version && wire.exists) return hit.snap;
    const snap = makeSnap(wire);
    cache.set(wire.path, { version: wire.version, snap });
    return snap;
  };
  const makeSnap = (wire: WireDoc) => {
    const data = wire.exists ? deepFreeze(structuredCloneJson(wire.data ?? {})) : undefined;
    return Object.freeze({ id: wire.id, exists: wire.exists, data: () => data, metadata: META });
  };

  type Snap = ReturnType<typeof makeSnap>;

  const querySnapshot = (wire: WireQuery, previous: Snap[] | null, cache: Map<string, { version: number | undefined; snap: Snap }>) => {
    const docs = wire.docs.map((d) => docSnapshot(d, cache));
    const before = previous ?? [];
    const changes = (() => {
      const out: { type: 'added' | 'modified' | 'removed'; doc: Snap; oldIndex: number; newIndex: number }[] = [];
      docs.forEach((doc, newIndex) => {
        const oldIndex = before.findIndex((b) => b.id === doc.id);
        if (oldIndex === -1) out.push({ type: 'added', doc, oldIndex: -1, newIndex });
        else if (before[oldIndex] !== doc) out.push({ type: 'modified', doc, oldIndex, newIndex });
      });
      before.forEach((old, oldIndex) => {
        if (!docs.some((d) => d.id === old.id)) out.push({ type: 'removed', doc: old, oldIndex, newIndex: -1 });
      });
      // Frozen at run time (delivered snapshots must not be mutated); typed mutable because the contract says so.
      return Object.freeze(out.map((c) => Object.freeze(c))) as unknown as typeof out;
    })();
    return Object.freeze({ docs, size: docs.length, empty: docs.length === 0, docChanges: () => changes, metadata: META });
  };

  interface QuerySpec { where: { field: string; op: string; value: unknown }[]; orderBy?: { field: string; dir: 'asc' | 'desc' }; limit?: number }

  function queryRef(path: string, spec: QuerySpec) {
    const run = (): Dict => ({ path, query: spec });
    const ref = {
      where: (field: string, op: string, value: unknown) => queryRef(path, { ...spec, where: [...spec.where, { field, op, value }] }),
      orderBy: (field: string, dir: 'asc' | 'desc' = 'asc') => queryRef(path, { ...spec, orderBy: { field, dir } }),
      limit: (n: number) => queryRef(path, { ...spec, limit: n }),
      get: async () => querySnapshot((await call('query', run())) as WireQuery, null, new Map()),
      onSnapshot: (next: (snap: ReturnType<typeof querySnapshot>) => void, error?: (e: { code: DbErrorCode; message: string }) => void) => {
        const cache = new Map<string, { version: number | undefined; snap: Snap }>();
        let previous: Snap[] | null = null;
        return bridge.subscribe('db', 'watchQuery', run(), {
          data: (value) => {
            const snap = querySnapshot(value as WireQuery, previous, cache);
            previous = snap.docs as Snap[];
            next(snap);
          },
          error: (e) => (error ? error(dbError(e)) : undefined),
        });
      },
    };
    return ref;
  }

  function collectionRef(path: string) {
    checked(() => collectionSegments(path));
    return {
      ...queryRef(path, { where: [] }),
      path,
      doc: (id?: string) => docRef(`${path}/${id ?? randomId()}`),
      add: async (data: Dict) => {
        const ref = docRef(`${path}/${randomId()}`);
        await ref.set(data);
        return ref;
      },
    };
  }

  function docRef(path: string): {
    id: string; path: string;
    get(): Promise<Snap>; set(d: Dict): Promise<void>; update(d: Dict): Promise<void>; delete(): Promise<void>;
    acquire(o: { holder: string; ttlMs?: number; data?: Dict }): Promise<{ acquired: boolean; version?: number; expiresAt?: string; holder?: string }>;
    onSnapshot(next: (snap: Snap) => void, error?: (e: { code: DbErrorCode; message: string }) => void): () => void;
    collection(sub: string): ReturnType<typeof collectionRef>;
  } {
    const segments = checked(() => docSegments(path));
    const id = segments[segments.length - 1] as string;
    return {
      id,
      path,
      get: async () => makeSnap((await call('get', { path })) as WireDoc),
      set: async (data) => void (await call('set', { path, data })),
      update: async (data) => void (await call('update', { path, data })),
      delete: async () => void (await call('delete', { path })),
      acquire: async (options) => (await call('acquire', { path, options })) as { acquired: boolean },
      onSnapshot: (next, error) => {
        const cache = new Map<string, { version: number | undefined; snap: Snap }>();
        return bridge.subscribe('db', 'watchDoc', { path }, {
          data: (value) => next(docSnapshot(value as WireDoc, cache)),
          error: (e) => (error ? error(dbError(e)) : undefined),
        });
      },
      collection: (sub) => collectionRef(`${path}/${sub.replace(/^\/+/, '')}`),
    };
  }

  return Object.freeze({ live, doc: (path: string) => docRef(path), collection: (path: string) => collectionRef(path) });
}

function structuredCloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/* ── artifact (alias self) ────────────────────────────────────────────── */

type ArtifactErrorCode = 'conflict' | 'not_writer' | 'not_declared' | 'too_large' | 'invalid_content' | 'read_only_path' | 'rate_limited' | 'consent_required' | 'upstream_error' | 'not_granted' | 'capability_disabled' | 'capability_removed' | 'transform_error';
type ArtifactFailure = { code: ArtifactErrorCode; message: string; live?: string };

function artifactError(error: unknown): ArtifactFailure {
  const f = asFailure(error);
  if (f.code === 'conflict') {
    const live = f.detail?.currentVersion;
    return { code: 'conflict', message: f.message, ...(typeof live === 'number' ? { live: String(live) } : {}) };
  }
  const code: ArtifactErrorCode =
    f.code === 'forbidden' ? 'not_writer' : f.code === 'invalid' ? 'invalid_content' : f.code === 'unsupported' ? 'capability_removed' : f.code === 'not_granted' ? 'not_granted' : 'upstream_error';
  return { code, message: f.message };
}

export function createArtifactNamespace(bridge: CapBridge) {
  const publish = async (html: unknown): Promise<{ version: string }> => {
    if (typeof html !== 'string') {
      throw { code: 'invalid_content', message: 'publish() takes one HTML string; multi-file publish is not served by this kit version' } satisfies ArtifactFailure;
    }
    try {
      return (await bridge.call('artifact', 'publish', { html })) as { version: string };
    } catch (error) {
      throw artifactError(error);
    }
  };
  const removed = (name: string) => async (): Promise<never> => {
    throw { code: 'capability_removed', message: `artifact.${name} is not served by this kit version; use publish(html)` } satisfies ArtifactFailure;
  };
  // The contract's second overload is a multi-file map. Accepting it in the type and refusing it at run
  // time (invalid_content, naming why) is more honest than a type that pretends it does not exist.
  return Object.freeze({ publish: publish as (html: string | Record<string, unknown>) => Promise<{ version: string }>, edit: removed('edit'), sync: removed('sync') });
}

/* ── permissions ──────────────────────────────────────────────────────── */

type PermissionState = 'granted' | 'prompt' | 'denied' | 'unavailable';

export function createPermissionsNamespace(bridge: CapBridge) {
  function state(): Promise<Record<string, PermissionState>>;
  function state(name: string): Promise<PermissionState>;
  async function state(name?: string): Promise<Record<string, PermissionState> | PermissionState> {
    try {
      return (await bridge.call('permissions', 'state', name === undefined ? {} : { name })) as never;
    } catch {
      return name === undefined ? {} : 'unavailable';
    }
  }
  return Object.freeze({
    state,
    request: async (names?: readonly string[]): Promise<Record<string, PermissionState>> => {
      try {
        return (await bridge.call('permissions', 'request', names ? { names: [...names] } : {})) as Record<string, PermissionState>;
      } catch {
        return {};
      }
    },
    manage: async (): Promise<void> => {
      try {
        await bridge.call('permissions', 'manage', {});
      } catch (error) {
        throw fail(asFailure(error).code === 'upstream_error' ? 'upstream_error' : 'unavailable', 'The permissions panel did not open; use the artifact\'s Permissions menu');
      }
    },
  });
}

/* ── downloads ────────────────────────────────────────────────────────── */

export function createDownloadsNamespace(bridge: CapBridge) {
  return Object.freeze({
    save: async (request: { filename: string; data: string | Blob | ArrayBuffer | ArrayBufferView; request?: string }): Promise<{ status: 'saved' | 'delivered' }> => {
      // The cheap checks run in the page too, so an obviously bad call never costs a round trip; the
      // chrome repeats them, because the page is not the party that has to be right.
      try {
        const size = typeof request.data === 'string' ? new TextEncoder().encode(request.data).length : request.data instanceof ArrayBuffer ? request.data.byteLength : ArrayBuffer.isView(request.data) ? request.data.byteLength : (request.data as Blob).size;
        checkDownload({ filename: request.filename, bytes: size });
      } catch (error) {
        if (error instanceof DownloadsRefusal) throw fail(error.code, error.message);
        throw fail('bad_request', 'The download request is malformed');
      }
      try {
        return (await bridge.call('downloads', 'save', { filename: request.filename, data: request.data, ...(request.request === undefined ? {} : { request: request.request }) })) as { status: 'saved' | 'delivered' };
      } catch (error) {
        const f = asFailure(error);
        throw fail(f.code === 'not_granted' || f.code === 'timeout' ? 'unavailable' : f.code, f.message);
      }
    },
  });
}

/* ── comments ─────────────────────────────────────────────────────────── */

interface DocPoint { x: number; y: number }

/** A stable-enough selector for an element: id when it has one, else the nth-of-type chain up to <body>. */
export function pathOfElement(el: Element): string {
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && node.tagName && node.tagName !== 'BODY' && node.tagName !== 'HTML') {
    if (node.id) {
      parts.unshift(`#${node.id}`);
      break;
    }
    const tag = node.tagName.toLowerCase();
    const siblings: Element[] = node.parentElement ? Array.from(node.parentElement.children).filter((c) => c.tagName === node!.tagName) : [];
    parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag);
    node = node.parentElement;
  }
  return parts.join(' > ').slice(0, 200) || 'body';
}

const pointOf = (at: Element | DocPoint): DocPoint => {
  if (typeof (at as Element).getBoundingClientRect === 'function') {
    const r = (at as Element).getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2 + (globalThis.scrollX ?? 0)), y: Math.round(r.top + r.height / 2 + (globalThis.scrollY ?? 0)) };
  }
  return at as DocPoint;
};

export function createCommentsNamespace(bridge: CapBridge) {
  const call = async (op: string, args: Dict): Promise<unknown> => {
    try {
      return await bridge.call('comments', op, args);
    } catch (error) {
      const f = asFailure(error);
      throw fail(f.code === 'invalid' ? 'invalid' : f.code === 'forbidden' ? 'forbidden' : f.code === 'unsupported' ? 'capability_removed' : f.code === 'not_found' ? 'not_found' : f.code, f.message);
    }
  };
  const anchorFor = async (el: Element) => ({ path: pathOfElement(el), ...pointOf(el) });
  return Object.freeze({
    openComposer: async (target: { element: Element } | { range: Range }): Promise<{ opened: boolean }> => {
      const el = 'element' in target ? target.element : (target.range.commonAncestorContainer instanceof Element ? target.range.commonAncestorContainer : target.range.commonAncestorContainer.parentElement);
      if (!el) return { opened: false };
      const quote = 'range' in target ? target.range.toString().slice(0, 160) : undefined;
      return (await call('openComposer', { anchor: await anchorFor(el), ...(quote ? { quote } : {}) })) as { opened: boolean };
    },
    anchorFor,
    create: (opts: { anchor: { path: string; x: number; y: number }; text: string }) => call('create', { anchor: opts.anchor, text: opts.text }) as Promise<{ threadId: string; commentId: string }>,
    reply: (threadId: string, text: string) => call('reply', { threadId, text }) as Promise<{ commentId: string }>,
    // There is no Claude in this runtime: these are the contract's own way of saying so.
    sendToClaude: (async () => { throw fail('claude_unavailable', 'There is no Claude session behind this view'); }) as (target: unknown) => Promise<{ threadId: string; commentId: string }>,
    canSendToClaude: async (): Promise<'available' | 'writers_only' | 'no_session' | 'off'> => 'off',
    resolve: async (threadId: string, resolved: boolean): Promise<void> => void (await call('resolve', { threadId, resolved })),
    delete: (async () => { throw fail('capability_removed', 'comments.delete is not served by this kit version'); }) as (threadId: string) => Promise<void>,
    customAnchors: async (callbacks: {
      mode: (on: boolean) => void; threads: (list: { id: string; anchor: string; resolved: boolean; active: boolean }[]) => void; reveal: (id: string) => void; composing?: (open: boolean) => void;
    }) => {
      const stop = bridge.subscribe('comments', 'customAnchors', {}, {
        data: (message) => {
          const m = message as { type?: string; on?: boolean; list?: never; id?: string; open?: boolean };
          if (m.type === 'mode') callbacks.mode(m.on === true);
          else if (m.type === 'threads') callbacks.threads((m.list ?? []) as never);
          else if (m.type === 'reveal' && typeof m.id === 'string') callbacks.reveal(m.id);
          else if (m.type === 'composing') callbacks.composing?.(m.open === true);
        },
        error: () => {},
      });
      return {
        compose: async (anchor: string, at: Element | DocPoint, opts?: { label?: string; detail?: string; area?: boolean }) =>
          (await call('customAnchors.compose', { anchor, at: pointOf(at), ...(opts ? { opts } : {}) })) as { opened: boolean },
        open: async (id: string, at: Element | DocPoint) => void (await call('customAnchors.open', { id, at: pointOf(at) })),
        placed: (map: Record<string, DocPoint>) => void bridge.call('comments', 'customAnchors.placed', { map }).catch(() => {}),
        domAnchor: (el: Element, ev?: { clientX: number; clientY: number }): [string, DocPoint] => [pathOfElement(el), ev ? { x: ev.clientX + (globalThis.scrollX ?? 0), y: ev.clientY + (globalThis.scrollY ?? 0) } : pointOf(el)],
        exitMode: () => void bridge.call('comments', 'customAnchors.exitMode', {}).catch(() => {}),
        release: () => stop(),
        areas: false as const,
      };
    },
  });
}

/* ── storage alias ────────────────────────────────────────────────────── */

export function createStorageAlias(bridge: CapBridge): ArtifactStorage {
  const run = (op: string, args: Dict) => bridge.call('storage', op, args);
  return {
    async get(key, opts) {
      return ((await run('get', { key, shared: opts?.shared === true })) ?? null) as StateRead | null;
    },
    async set(key, value, opts) {
      return (await run('set', { key, value, shared: opts?.shared === true, ...(opts && 'expectRev' in opts ? { expectRev: opts.expectRev ?? null } : {}) })) as { rev: number };
    },
    async delete(key, opts) {
      return (await run('delete', { key, shared: opts?.shared === true })) as boolean;
    },
    async list(prefix, opts) {
      return (await run('list', { prefix: prefix ?? '', shared: opts?.shared === true })) as StateSummary[];
    },
  };
}

/* ── claude.use ───────────────────────────────────────────────────────── */

/** A factory may resolve null: the capability is declared and served, but this view cannot run it (dictation without a recognizer). */
const FACTORIES: Record<string, (bridge: CapBridge) => object | null | Promise<object | null>> = {
  user: createUserNamespace,
  db: createDbNamespace,
  artifact: createArtifactNamespace,
  permissions: createPermissionsNamespace,
  downloads: createDownloadsNamespace,
  comments: createCommentsNamespace,
  assets: createAssetsNamespace,
  files: createFilesNamespace,
  room: createRoomNamespace,
  sample: createSampleNamespace,
  mcp: createMcpNamespace,
  dictation: async (bridge) => ((await dictationOffered(bridge)) ? createDictationNamespace(bridge) : null),
};

export interface ClaudeCompat {
  readonly claude: { readonly use: (name: string) => Promise<object | null> };
  readonly storage: ArtifactStorage;
  readonly bridge: CapBridge;
  dispose(): void;
}

export interface ClaudeCompatOptions extends CapBridgeOptions {
  /** Share a bridge (tests); by default one is installed on `view`. */
  readonly bridge?: CapBridge;
}

export function installClaudeCompat(options: ClaudeCompatOptions = {}): ClaudeCompat {
  const view = options.view ?? (globalThis as unknown as Window & typeof globalThis);
  const bridge = options.bridge ?? installCapabilityBridge(options);
  const target = view as unknown as Record<string, unknown>;

  let manifest: Promise<readonly { name: string; config?: Dict; live?: boolean }[]> | undefined;
  const served = () => (manifest ??= bridge.call('runtime', 'manifest').then((list) => (Array.isArray(list) ? (list as { name: string; live?: boolean }[]) : []), () => []));

  const memo = new Map<string, Promise<object | null>>();
  const use = (name: string): Promise<object | null> => {
    const descriptor = typeof name === 'string' ? describeCapability(name) : undefined;
    const factory = descriptor ? FACTORIES[descriptor.name] : undefined;
    if (!descriptor || !factory) return Promise.resolve(null);
    const existing = memo.get(descriptor.name);
    if (existing) return existing;
    const pending = served().then(async (list) => {
      const entry = list.find((e) => e.name === descriptor.name);
      if (entry) {
        const namespace = entry.name === 'db' ? createDbNamespace(bridge, entry.live === true) : await factory(bridge);
        if (namespace === null) memo.delete(descriptor.name);
        return namespace;
      }
      // Not served here: forget the promise so a miss has no stable identity, as the contract says.
      memo.delete(descriptor.name);
      return null;
    });
    memo.set(descriptor.name, pending);
    return pending;
  };

  const claude = Object.freeze({ use });
  Object.defineProperty(view, 'claude', { value: claude, writable: false, configurable: true, enumerable: true });
  const storage = createStorageAlias(bridge);
  Object.defineProperty(view, 'storage', { value: storage, writable: false, configurable: true, enumerable: true });
  const existing = target.artifactkit as Dict | undefined;
  target.artifactkit = Object.assign(existing ?? {}, { storage });

  return {
    claude,
    storage,
    bridge,
    dispose() {
      if (!options.bridge) bridge.dispose();
      delete target.claude;
      delete target.storage;
    },
  };
}

export { capError };
