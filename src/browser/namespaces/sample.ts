/**
 * `claude.use("sample")` in the page (ADR 0005 §7): one function, one promise, with `.json` and
 * `.limits`.
 *
 * What the page does and does not own. It validates the call (so a malformed one never costs a round
 * trip), throttles `onText` to a few calls a second, runs the page's own tools when the model asks for
 * them, and honours `signal`. It does NOT hold a key, ask for consent, cache, or rate-limit: the chrome
 * provider asks the viewer and caches, and the server enforces every limit again. A tool's `execute`
 * lives only here; what crosses to the model is its name, description and schema.
 *
 * Everything fails the same way, as one rejected plain object `{code, message, text?}`, never a
 * synchronous throw, and the call leaves the page on the next microtask so a call aborted in the same
 * synchronous block sends nothing, asks nothing and costs nothing.
 */

import {
  MAX_TOOL_RESULT_BYTES, MODEL_TIERS, TOOL_TIMEOUT_MS, isSampleErrorCode, parseSampleJson, validateCache, validateInput, validateToolSpecs,
  SampleFailure, type SampleErrorCode, type SampleToolSpec,
} from '../../domain/sample/sample.ts';
import type { CapBridge } from '../cap-bridge.ts';

interface SampleError { code: SampleErrorCode; message: string; text?: string }

const fail = (code: SampleErrorCode, message: string, text?: string): SampleError => ({ code, message, ...(text ? { text } : {}) });

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const isSignal = (v: unknown): v is AbortSignal =>
  typeof v === 'object' && v !== null && typeof (v as AbortSignal).aborted === 'boolean' && typeof (v as AbortSignal).addEventListener === 'function';

/** Name the option the caller probably meant, as the contract promises for a non-object `options`. */
function wrongOptions(v: unknown): string {
  if (typeof Blob !== 'undefined' && v instanceof Blob) return 'options is a plain object; did you mean { images: file }?';
  if (typeof FileList !== 'undefined' && v instanceof FileList) return 'options is a plain object; did you mean { images: fileList }?';
  if (typeof v === 'function') return 'options is a plain object; did you mean { onText: fn }?';
  if (typeof AbortController !== 'undefined' && v instanceof AbortController) return 'options is a plain object; did you mean { signal: controller.signal }?';
  if (typeof v === 'string') return 'options is a plain object; the prompt is the first argument';
  return 'options is a plain object';
}

const bytesOf = (text: string): number => new TextEncoder().encode(text).length;

type Tier = 'default' | 'complex' | 'quick';
interface SampleResult { text: string; truncated: boolean; modelTierApplied: Tier; modelApplied?: string }
interface SampleLimits {
  maxPromptBytes: number;
  images?: { maxCount: number; maxInputBytes: number; mediaTypes: string[] };
  tools?: { maxCount: number };
}

export interface SampleNamespaceEnv {
  /** ms between `onText` calls. Default 120 ("a few times a second at most"). */
  readonly throttleMs?: number;
  readonly toolTimeoutMs?: number;
}

export function createSampleNamespace(bridge: CapBridge, env: SampleNamespaceEnv = {}) {
  const throttleMs = env.throttleMs ?? 120;
  const toolTimeoutMs = env.toolTimeoutMs ?? TOOL_TIMEOUT_MS;

  function run(verb: 'sample' | 'json', input: unknown, options: unknown): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      // ── validation: a page bug is `invalid_request`, nothing was sent ──
      let messages;
      let specs: SampleToolSpec[] = [];
      let tools: { name: string; execute: (input: Record<string, unknown>, ctx: { signal: AbortSignal }) => unknown }[] = [];
      let cache;
      let images: Blob[] = [];
      let onText: ((u: { text: string; delta: string }) => void) | undefined;
      let signal: AbortSignal | undefined;
      let opts: Record<string, unknown> = {};
      try {
        if (options !== undefined && !isPlain(options)) throw new SampleFailure('invalid_request', wrongOptions(options));
        opts = (options ?? {}) as Record<string, unknown>;
        messages = validateInput(input);
        if (opts.signal !== undefined) {
          if (!isSignal(opts.signal)) throw new SampleFailure('invalid_request', 'signal must be an AbortSignal (pass ctl.signal, not the controller)');
          signal = opts.signal;
        }
        if (opts.onText !== undefined) {
          if (typeof opts.onText !== 'function') throw new SampleFailure('invalid_request', 'onText must be a function');
          onText = opts.onText as typeof onText;
        }
        if (opts.modelTier !== undefined && !(MODEL_TIERS as readonly unknown[]).includes(opts.modelTier)) throw new SampleFailure('invalid_request', `modelTier is one of ${MODEL_TIERS.join(', ')}`);
        cache = validateCache(opts.cache);
        if (opts.tools !== undefined) {
          specs = validateToolSpecs(opts.tools);
          tools = (opts.tools as typeof tools);
          tools.forEach((t, i) => { if (typeof t.execute !== 'function') throw new SampleFailure('invalid_request', `tools[${i}].execute must be a function`); });
          if (opts.cache !== undefined && opts.cache !== false) throw new SampleFailure('invalid_request', 'cache cannot be combined with tools (a call with tools is never stored)');
        }
        if (opts.images !== undefined) {
          const list = Array.isArray(opts.images) ? opts.images : typeof FileList !== 'undefined' && opts.images instanceof FileList ? Array.from(opts.images) : [opts.images];
          if (list.some((b) => typeof Blob === 'undefined' || !(b instanceof Blob))) throw new SampleFailure('invalid_request', 'images must be Blobs or Files (the page cannot fetch images from URLs)');
          images = list as Blob[];
        }
      } catch (error) {
        if (error instanceof SampleFailure) return reject(fail(error.code, error.message));
        return reject(fail('invalid_request', 'The call is malformed'));
      }

      const ctl = new AbortController();
      let settled = false;
      let latest = '';
      let shown = '';
      let flushTimer: ReturnType<typeof setTimeout> | undefined;
      let lastShow = 0;
      let runId: string | undefined;
      let stop: (() => void) | undefined;

      const show = () => {
        flushTimer = undefined;
        if (settled || latest === shown) return;
        const delta = latest.startsWith(shown) ? latest.slice(shown.length) : latest;
        shown = latest;
        lastShow = Date.now();
        try { onText?.({ text: latest, delta }); } catch (e) { try { globalThis.reportError?.(e); } catch { /* nothing */ } }
      };
      const settle = (finish: () => void) => {
        if (settled) return;
        show();
        settled = true;
        if (flushTimer) clearTimeout(flushTimer);
        signal?.removeEventListener('abort', onAbort);
        ctl.abort();
        finish();
      };
      const onAbort = () => {
        const text = shown || undefined;
        stop?.();
        settle(() => reject(fail('cancelled', 'The call was cancelled', text)));
      };

      if (signal?.aborted) return reject(fail('cancelled', 'The call was cancelled before it started'));
      signal?.addEventListener('abort', onAbort, { once: true });

      const runTool = async (event: { id: string; name: string; input: Record<string, unknown> }) => {
        const tool = tools.find((t) => t.name === event.name);
        const timeout = setTimeout(() => ctl.abort(), toolTimeoutMs);
        let content: string;
        let isError = false;
        try {
          if (!tool) throw new Error(`No tool named ${event.name}`);
          const value = await tool.execute(event.input ?? {}, { signal: ctl.signal });
          content = typeof value === 'string' ? value : (JSON.stringify(value) ?? 'null');
          if (bytesOf(content) > MAX_TOOL_RESULT_BYTES) throw new Error(`The tool returned more than ${MAX_TOOL_RESULT_BYTES} bytes; return less`);
        } catch (e) {
          isError = true;
          content = `Error: ${e instanceof Error ? e.message : String(e)}`;
        } finally {
          clearTimeout(timeout);
        }
        if (!settled && runId) await bridge.call('sample', 'toolResult', { run: runId, id: event.id, content, isError }).catch(() => undefined);
      };

      // ── the request leaves on the next microtask, not when the caller awaits ──
      queueMicrotask(() => {
        if (settled) return;
        if (signal?.aborted) return onAbort();
        stop = bridge.subscribe(
          'sample',
          'run',
          {
            verb,
            messages,
            options: {
              ...(opts.modelTier === undefined ? {} : { modelTier: opts.modelTier }),
              ...(typeof opts.model === 'string' ? { model: opts.model } : {}),
              ...(opts.effort === undefined ? {} : { effort: opts.effort }),
              cache,
              json: verb === 'json',
              ...(specs.length > 0 ? { tools: specs } : {}),
              ...(images.length > 0 ? { images } : {}),
            },
          },
          {
            data: (value) => {
              const e = value as { type?: string; run?: string; text?: string; id?: string; name?: string; input?: Record<string, unknown>; truncated?: boolean; modelTierApplied?: string; modelApplied?: string };
              if (settled) return;
              if (e.type === 'started' && typeof e.run === 'string') runId = e.run;
              else if (e.type === 'text' && typeof e.text === 'string') {
                latest = e.text;
                if (Date.now() - lastShow >= throttleMs) show();
                else if (!flushTimer) flushTimer = setTimeout(show, throttleMs);
              } else if (e.type === 'tool_call' && typeof e.id === 'string' && typeof e.name === 'string') void runTool({ id: e.id, name: e.name, input: e.input ?? {} });
              else if (e.type === 'done' && typeof e.text === 'string') {
                latest = e.text;
                const full = e.text;
                const meta = { truncated: e.truncated === true, modelTierApplied: e.modelTierApplied ?? 'default', ...(e.modelApplied ? { modelApplied: e.modelApplied } : {}) };
                if (verb === 'sample') return settle(() => resolve({ text: full, ...meta }));
                const parsed = parseSampleJson(full);
                if (!parsed.ok || meta.truncated) {
                  return settle(() => reject(fail('invalid_json', meta.truncated ? 'The reply was cut short before the JSON was complete' : 'The reply held no parseable JSON value', full)));
                }
                settle(() => resolve({ value: parsed.value }));
              }
            },
            error: (e) => {
              if (settled) return;
              const detail = e.detail as { text?: string } | undefined;
              const code: SampleErrorCode = isSampleErrorCode(e.code) ? e.code : e.code === 'forbidden' ? 'not_declared' : 'upstream_error';
              const text = typeof detail?.text === 'string' ? detail.text : shown || undefined;
              settle(() => reject(fail(code, e.message, code === 'refused' ? undefined : text)));
            },
          },
        );
      });
    });
  }

  const sample = (input: unknown, options?: unknown): Promise<SampleResult> => run('sample', input, options) as unknown as Promise<SampleResult>;
  const json = <T = unknown>(input: unknown, options?: unknown): Promise<T> => run('json', input, options).then((r) => r.value as T);
  const limits = async (): Promise<SampleLimits> => {
    try {
      return (await bridge.call('sample', 'limits', {})) as SampleLimits;
    } catch (error) {
      const e = error as { code?: string; message?: string };
      throw fail(isSampleErrorCode(e.code) ? e.code : 'upstream_error', e.message ?? 'limits() is unavailable');
    }
  };
  return Object.freeze(Object.assign(sample, { json, limits }));
}
