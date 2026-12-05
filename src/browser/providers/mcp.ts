/**
 * `mcp` in the chrome: the call cache, the watches and the (optional) per-server consent.
 *
 * What lives here and not in the page: results are cached per viewer and artifact in this provider's
 * memory (discarded with the provider on sign-out), `watchTool` refreshes on a timer the page cannot
 * see, and identical watchers share one fetch. What lives on the server and not here: the manifest, the
 * credentials, the level check. A page that talks to this provider directly gets nothing the server
 * would not give it.
 *
 * Cache policy (the contract's): a tool with a wire-explicit `readOnlyHint: true` defaults to
 * `{staleTime: 0, gcTime: 5 min}`; an unannotated tool or a declared write is not cached by default; an
 * explicit `cache` object opts in, EXCEPT on a declared write, where it is ignored (a write is never
 * cached or re-executed by cache machinery). `callTool` serves an entry only while it is younger than
 * `staleTime`; it never serves stale and never revalidates behind the page's back. `watchTool` is the
 * one place a stale value is replayed (marked `revalidating: true`) because its handler hears the fix.
 * `refetchInterval` is clamped to a 30 s floor and paused while the page is hidden.
 */

import { DEFAULT_GC_MS, MAX_GC_MS, MAX_STALE_MS, MIN_REFETCH_MS, stableStringify } from '../../domain/tools/tools.ts';
import type { CapabilityProvider, SubscriptionSink } from '../host.ts';
import { readFailure, relayed } from './cap-failure.ts';

export interface McpProviderOptions {
  readonly now?: () => number;
  /** Ask the viewer about one server before the first call on it. Omit when the host needs no such prompt. */
  readonly consent?: (server: string) => Promise<boolean>;
  /** Where "the page is hidden" comes from. Default `document`. */
  readonly visibility?: { hidden(): boolean; onChange(fn: () => void): () => void };
  /** The poll floor for `refetchInterval`. The contract's 30 s; lowered only by tests. */
  readonly minRefetchMs?: number;
}

interface Policy { staleTime: number; gcTime: number; refresh: boolean }
interface Entry { result: Record<string, unknown>; storedAt: number; gcTime: number }

const defaultVisibility = () => ({
  hidden: () => typeof document !== 'undefined' && document.hidden === true,
  onChange: (fn: () => void) => {
    if (typeof document === 'undefined') return () => undefined;
    document.addEventListener('visibilitychange', fn);
    return () => document.removeEventListener('visibilitychange', fn);
  },
});

const badName = (what: string, value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value) ? null : `${what} must be a plain string of 1 to 256 characters`;

const clamp = (n: unknown, max: number, fallback: number): number => (typeof n === 'number' && Number.isFinite(n) ? Math.min(Math.max(n, 0), max) : fallback);

export function createMcpProvider(inner: CapabilityProvider, options: McpProviderOptions = {}): CapabilityProvider {
  const now = options.now ?? (() => Date.now());
  const visibility = options.visibility ?? defaultVisibility();
  const cache = new Map<string, Entry>();
  const flights = new Map<string, Promise<Record<string, unknown>>>();
  const annotations = new Map<string, Promise<{ readOnlyHint?: boolean } | undefined>>();
  const consent = new Map<string, Promise<boolean>>();
  const watchers = new Map<string, Set<{ sink: SubscriptionSink; policy: Policy }>>();
  // A JSON array, so no choice of server and tool names can make two different pairs spell one identity.
  const identityOf = (server: string, tool: string, input: unknown) => JSON.stringify([server, tool, stableStringify(input ?? null)]);
  const scopeOf = (id: string) => JSON.parse(id) as [string, string, string];

  const annotationOf = (server: string, tool: string): Promise<{ readOnlyHint?: boolean } | undefined> => {
    const key = `${server}\u0000${tool}`;
    let p = annotations.get(key);
    if (!p) {
      p = inner.call('describeTool', { server, tool }).then((d) => (d as { annotations?: { readOnlyHint?: boolean } }).annotations, () => undefined);
      annotations.set(key, p);
      // An unknown answer is not remembered for long: the next call may find the server back.
      void p.then((a) => { if (a === undefined) annotations.delete(key); });
    }
    return p;
  };

  const allowed = async (server: string): Promise<boolean> => {
    if (!options.consent) return true;
    let p = consent.get(server);
    if (!p) consent.set(server, (p = options.consent(server).catch(() => false)));
    return p;
  };

  /** The effective policy for one call, or null when it must not be cached. */
  const policyFor = async (server: string, tool: string, requested: unknown): Promise<Policy | null> => {
    if (requested === false) return null;
    const hint = (await annotationOf(server, tool))?.readOnlyHint;
    if (requested === undefined) return hint === true ? { staleTime: 0, gcTime: DEFAULT_GC_MS, refresh: false } : null;
    if (hint === false) return null;
    const r = (typeof requested === 'object' && requested !== null ? requested : {}) as { staleTime?: unknown; gcTime?: unknown; refresh?: unknown };
    const gcTime = clamp(r.gcTime, MAX_GC_MS, DEFAULT_GC_MS);
    if (typeof r.gcTime === 'number' && r.gcTime <= 0) return null;
    return { staleTime: clamp(r.staleTime, MAX_STALE_MS, 0), gcTime, refresh: r.refresh === true };
  };

  const fresh = (e: Entry | undefined, policy: Policy) => e !== undefined && now() - e.storedAt < Math.min(policy.staleTime, e.gcTime);
  const alive = (e: Entry | undefined): e is Entry => e !== undefined && now() - e.storedAt < e.gcTime;

  const store = (id: string, result: Record<string, unknown>, policy: Policy) => {
    cache.set(id, { result, storedAt: now(), gcTime: policy.gcTime });
    for (const w of watchers.get(id) ?? []) w.sink.data({ type: 'data', result: { ...result } });
  };

  const execute = (server: string, tool: string, input: unknown, id: string, policy: Policy | null): Promise<Record<string, unknown>> => {
    const existing = policy ? flights.get(id) : undefined;
    if (existing) return existing;
    const p = (inner.call('callTool', { server, tool, input: input ?? null }) as Promise<Record<string, unknown>>).then((result) => {
      if (policy) store(id, result, policy);
      return result;
    });
    if (policy) {
      flights.set(id, p);
      const done = () => { if (flights.get(id) === p) flights.delete(id); };
      p.then(done, done);
    }
    return p;
  };

  const failure = (error: unknown, server?: string) => {
    const f = readFailure(error);
    const code = f.code === 'forbidden' ? 'not_granted' : f.code;
    return { code, message: f.message, detail: { ...(f.retryable ? { retryable: true } : {}), ...(f.retryAfterMs === undefined ? {} : { retryAfterMs: f.retryAfterMs }), ...(f.server ?? server ? { server: f.server ?? server } : {}), ...(f.result === undefined ? {} : { result: f.result }) } };
  };

  /** The `{type: 'error'}` event a watch handler receives, with the hints flat on the error as the contract has them. */
  const errorEvent = (error: unknown, server?: string) => {
    const f = failure(error, server);
    return { type: 'error', error: { code: f.code, message: f.message, ...f.detail } };
  };

  const invalidateMatching = (server?: string, tool?: string, input?: unknown) => {
    const wanted = input === undefined ? undefined : stableStringify(input ?? null);
    const match = (id: string) => {
      const [s, t, i] = scopeOf(id);
      return (server === undefined || s === server) && (tool === undefined || t === tool) && (wanted === undefined || i === wanted);
    };
    for (const id of [...cache.keys()]) if (match(id)) cache.delete(id);
    return [...watchers.keys()].filter(match);
  };

  return {
    async call(op, args) {
      switch (op) {
        case 'listTools':
        case 'describeTool':
          try { return await inner.call(op, args); } catch (error) { const f = failure(error); throw relayed({ code: f.code, message: f.message, ...f.detail }); }
        case 'invalidate': {
          const stale = invalidateMatching(args.server as string | undefined, args.tool as string | undefined, 'input' in args ? args.input : undefined);
          // Matching WATCHED identities re-execute and deliver.
          for (const id of stale) {
            const [server, tool] = scopeOf(id);
            const sinks = watchers.get(id);
            const first = sinks?.values().next().value;
            if (first) void execute(server, tool, JSON.parse(scopeOf(id)[2] ?? 'null'), id, first.policy).catch((e) => { for (const w of sinks ?? []) w.sink.data(errorEvent(e, server)); });
          }
          return null;
        }
        default:
          throw relayed({ code: 'capability_removed', message: `mcp has no operation "${op}"` });
      }
    },

    subscribe(op, args, sink) {
      if (op !== 'call' && op !== 'watch') throw relayed({ code: 'capability_removed', message: `mcp has no stream "${op}"` });
      // The page names the server and tool; they are cache keys and go to the server, so they must be what they claim to be.
      const wrong = badName('server', args.server) ?? badName('tool', args.tool);
      if (wrong) {
        queueMicrotask(() => (op === 'watch' ? sink.data(errorEvent(relayed({ code: 'bad_request', message: wrong }))) : sink.error({ code: 'bad_request', message: wrong })));
        return () => undefined;
      }
      const server = args.server as string;
      const tool = args.tool as string;
      const input = args.input ?? null;
      const id = identityOf(server, tool, input);
      let live = true;

      if (op === 'call') {
        void (async () => {
          try {
            if (!(await allowed(server))) throw relayed({ code: 'not_in_manifest', message: `The viewer has not allowed ${server} for this page`, server });
            const policy = await policyFor(server, tool, args.cache);
            if (policy) {
              const hit = cache.get(id);
              if (!policy.refresh && fresh(hit, policy) && hit) {
                if (live) sink.data({ ...hit.result, cache: { storedAt: hit.storedAt, revalidating: false } });
                return void (live && sink.end());
              }
            }
            const result = await execute(server, tool, input, id, policy);
            if (!live) return;
            sink.data(result);
            sink.end();
          } catch (error) {
            if (live) { const f = failure(error, server); sink.error({ code: f.code, message: f.message, detail: f.detail }); }
          }
        })();
        return () => { live = false; };
      }

      if (op === 'watch') {
        const o = (args.options ?? {}) as { cache?: unknown; refetchInterval?: unknown };
        let timer: ReturnType<typeof setInterval> | undefined;
        let unwatch = () => undefined as void;
        let offVisibility = () => undefined as void;
        void (async () => {
          try {
            if (!(await allowed(server))) throw relayed({ code: 'not_in_manifest', message: `The viewer has not allowed ${server} for this page`, server });
            const hint = (await annotationOf(server, tool))?.readOnlyHint;
            if (hint === false) throw relayed({ code: 'bad_request', message: 'watchTool is for reads; this tool is declared a write', server });
            const requested = typeof o.cache === 'object' && o.cache !== null ? { ...(o.cache as object) } : undefined;
            const policy = (await policyFor(server, tool, requested ?? { staleTime: 0, gcTime: DEFAULT_GC_MS })) ?? { staleTime: 0, gcTime: DEFAULT_GC_MS, refresh: false };
            if (!live) return;

            const entry = { sink: { data: (v: unknown) => live && sink.data(v), error: (e: never) => live && sink.error(e), end: () => undefined } as SubscriptionSink, policy };
            let set = watchers.get(id);
            if (!set) watchers.set(id, (set = new Set()));
            set.add(entry);
            unwatch = () => { set?.delete(entry); if (set?.size === 0) watchers.delete(id); };

            const refresh = async () => {
              try { await execute(server, tool, input, id, policy); } catch (error) { if (live) sink.data(errorEvent(error, server)); }
            };

            const hit = cache.get(id);
            if (alive(hit)) {
              const stale = !fresh(hit, policy);
              sink.data({ type: 'data', result: { ...hit.result, cache: { storedAt: hit.storedAt, revalidating: stale } } });
              if (stale) void refresh();
            } else void refresh();

            if (typeof o.refetchInterval === 'number' && o.refetchInterval > 0) {
              const every = Math.max(o.refetchInterval, options.minRefetchMs ?? MIN_REFETCH_MS);
              let missed = false;
              timer = setInterval(() => { if (visibility.hidden()) missed = true; else void refresh(); }, every);
              (timer as { unref?: () => void }).unref?.();
              offVisibility = visibility.onChange(() => { if (!visibility.hidden() && missed) { missed = false; void refresh(); } });
            }
          } catch (error) {
            if (live) sink.data(errorEvent(error, server));
          }
        })();
        return () => { live = false; if (timer) clearInterval(timer); offVisibility(); unwatch(); };
      }

      // Unreachable: `op` was narrowed to call or watch above.
      return () => undefined;
    },
  };
}

