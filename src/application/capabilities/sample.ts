/**
 * `sample` on the server: runs a `Sampler` for one viewer and relays the page's tools (ADR 0005 §7).
 *
 * The wire is a run you start and then poll, not one long request, because the capability door is a
 * request/reply and the answer streams. `start` validates and queues; the run executes in this
 * process, appending text and tool requests to a buffer; `poll` waits for the buffer to grow and hands
 * over what is new; `toolResult` is the chrome relaying what the page's function returned; `cancel`
 * and an idle watchdog stop a run nobody is listening to, so a closed tab cannot keep spending the
 * host's key.
 *
 * What the host's key makes necessary, which Claude (spending the viewer's own plan) does not need:
 *  - a floor on who may call (`interact` and above, signed in; the descriptor enforces it);
 *  - a per-viewer budget: a couple of runs at once, a few waiting, and a rate; past it `rate_limited`;
 *  - every input is validated here again, whatever the page checked.
 * Not modelled: the viewer's own usage limit, and consent (UX: the chrome asks, see the provider).
 * State is in this process, so a run cannot survive a restart or move between instances; the long-poll
 * hold also needs a host that can keep a request open (Node, a container, a Durable Object), not a
 * request-per-isolate worker.
 */

import { invalid } from '../../domain/errors.ts';
import { TokenBucket } from '../../domain/room/room.ts';
import {
  IMAGE_LIMITS, IMAGE_MEDIA_TYPES, MAX_PROMPT_BYTES, MAX_TOOLS, MAX_TOOL_RESULT_BYTES, MODEL_TIERS, EFFORTS, TOOL_TIMEOUT_MS,
  SampleFailure, validateInput, validateToolSpecs, type ModelTier, type SampleEffort, type SampleToolSpec,
} from '../../domain/sample/sample.ts';
import type { Sampler, SamplerImage } from '../../ports/index.ts';
import { fail } from './failure.ts';
import type { CapabilityContext, CapabilityModule } from './types.ts';

export interface SampleModuleOptions {
  /** Runs one viewer may have executing at once. Default 2. */
  readonly concurrent?: number;
  /** Further runs one viewer may have waiting. Default 3. */
  readonly queued?: number;
  /** Starts per minute per viewer, with a burst. Default 20 and 6. */
  readonly perMinute?: number;
  readonly burst?: number;
  /** A run nobody polls for this long is cancelled. Default 60 s. */
  readonly idleMs?: number;
}

type Item =
  | { seq: number; type: 'text'; text: string }
  | { seq: number; type: 'tool_call'; id: string; name: string; input: unknown }
  | { seq: number; type: 'done'; text: string; truncated: boolean; modelTierApplied: ModelTier; modelApplied?: string }
  | { seq: number; type: 'error'; code: string; message: string; text?: string };

/** `Omit` on a union collapses it, so distribute by hand. */
type NewItem = Item extends infer I ? (I extends { seq: number } ? Omit<I, 'seq'> : never) : never;
type NewFinal = NewItem & { type: 'done' | 'error' };

interface Run {
  readonly id: string;
  readonly artifactId: string;
  readonly owner: string;
  items: Item[];
  seq: number;
  finished: boolean;
  waiters: Set<() => void>;
  controller: AbortController;
  tools: Map<string, { resolve(v: { content: string; isError: boolean }): void; reject(e: unknown): void; timer: ReturnType<typeof setTimeout> }>;
  watchdog: ReturnType<typeof setTimeout> | undefined;
  release: (() => void) | undefined;
}

interface Viewer { running: number; queue: (() => void)[]; bucket: TokenBucket; usedAt: number }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const base64Bytes = (b64: string): number => Math.floor((b64.length * 3) / 4);

function readImages(raw: unknown): SamplerImage[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw fail('image_rejected', 'images is a list of { mediaType, data }');
  if (raw.length > IMAGE_LIMITS.maxCount) throw fail('image_rejected', `at most ${IMAGE_LIMITS.maxCount} images per call`);
  return raw.map((img, i) => {
    if (!isObject(img) || typeof img.mediaType !== 'string' || typeof img.data !== 'string') throw fail('image_rejected', `image ${i} is { mediaType, data }`);
    if (!(IMAGE_MEDIA_TYPES as readonly string[]).includes(img.mediaType)) throw fail('image_rejected', `image ${i} is ${img.mediaType.slice(0, 40)}; JPEG, PNG, WebP and GIF are accepted`);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(img.data) || base64Bytes(img.data) > IMAGE_LIMITS.maxInputBytes) throw fail('image_rejected', `image ${i} is not valid base64 or is over ${IMAGE_LIMITS.maxInputBytes} bytes`);
    return { mediaType: img.mediaType, data: img.data };
  });
}

const timer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
  const t = setTimeout(fn, ms);
  (t as { unref?: () => void }).unref?.();
  return t;
};

export function createSampleModule(sampler: Sampler, options: SampleModuleOptions = {}): CapabilityModule {
  const concurrent = options.concurrent ?? 2;
  const queued = options.queued ?? 3;
  const perMinute = options.perMinute ?? 20;
  const burst = options.burst ?? 6;
  const idleMs = options.idleMs ?? 60_000;
  const runs = new Map<string, Run>();
  const viewers = new Map<string, Viewer>();
  let ids = 0;

  const wake = (run: Run) => { for (const w of [...run.waiters]) w(); };
  const push = (run: Run, item: NewItem) => {
    const next = { ...item, seq: ++run.seq } as Item;
    // Text is the whole answer so far, so a newer text item makes the older one redundant.
    if (next.type === 'text') run.items = run.items.filter((i) => i.type !== 'text');
    run.items.push(next);
    wake(run);
  };

  const finish = (run: Run, last: NewFinal) => {
    if (run.finished) return;
    run.finished = true;
    push(run, last);
    for (const [, t] of run.tools) { clearTimeout(t.timer); t.reject(new SampleFailure('cancelled', 'The call ended')); }
    run.tools.clear();
    if (run.watchdog) clearTimeout(run.watchdog);
    run.release?.();
    // Kept briefly so the final poll can be repeated after a lost reply, then forgotten.
    timer(() => runs.delete(run.id), 60_000);
  };

  const arm = (run: Run) => {
    if (run.watchdog) clearTimeout(run.watchdog);
    if (run.finished) return;
    run.watchdog = timer(() => {
      run.controller.abort();
      finish(run, { type: 'error', code: 'cancelled', message: 'Nobody was listening, so the call was stopped' });
    }, idleMs);
  };

  const viewerOf = (key: string, nowMs: number): Viewer => {
    // A viewer's bucket outlives their runs (a flood of instant calls must still hit the rate), so entries
    // are pruned by age, and only once the map is large, rather than when a viewer goes quiet.
    if (viewers.size > 500) for (const [k, x] of viewers) if (x.running === 0 && x.queue.length === 0 && nowMs - x.usedAt > 600_000) viewers.delete(k);
    let v = viewers.get(key);
    if (!v) viewers.set(key, (v = { running: 0, queue: [], bucket: new TokenBucket(nowMs, perMinute / 60, burst), usedAt: nowMs }));
    v.usedAt = nowMs;
    return v;
  };

  const owned = (ctx: CapabilityContext, args: Record<string, unknown>): Run => {
    const run = typeof args.run === 'string' ? runs.get(args.run) : undefined;
    if (!run || run.artifactId !== ctx.artifactId || run.owner !== ctx.principal?.id) throw invalid('No such run (it may have finished and been forgotten)');
    return run;
  };

  const limitsFor = (ctx: CapabilityContext) => ({
    maxPromptBytes: MAX_PROMPT_BYTES,
    ...(ctx.config.images === true && sampler.capabilities.images ? { images: { maxCount: IMAGE_LIMITS.maxCount, maxInputBytes: IMAGE_LIMITS.maxInputBytes, mediaTypes: [...IMAGE_MEDIA_TYPES] } } : {}),
    ...(sampler.capabilities.tools ? { tools: { maxCount: MAX_TOOLS } } : {}),
  });

  return {
    name: 'sample',

    async call(ctx, op, args) {
      const principal = ctx.principal;
      if (!principal) throw fail('not_granted', 'Sampling is for signed-in viewers');

      switch (op) {
        case 'limits':
          return limitsFor(ctx);

        case 'start': {
          const nowMs = ctx.deps.runtime.now().getTime();
          const o = isObject(args.options) ? args.options : {};
          let messages;
          try {
            messages = validateInput(args.messages);
          } catch (error) {
            if (error instanceof SampleFailure) throw fail(error.code, error.message);
            throw error;
          }
          const tier = o.modelTier === undefined ? 'default' : o.modelTier;
          if (!(MODEL_TIERS as readonly unknown[]).includes(tier)) throw fail('invalid_request', `modelTier is one of ${MODEL_TIERS.join(', ')}`);
          if (o.effort !== undefined && !(EFFORTS as readonly unknown[]).includes(o.effort)) throw fail('invalid_request', `effort is one of ${EFFORTS.join(', ')}`);
          if (o.model !== undefined && (typeof o.model !== 'string' || o.model.length > 128)) throw fail('invalid_request', 'model is a model id string');

          let tools: SampleToolSpec[] = [];
          if (o.tools !== undefined && !(Array.isArray(o.tools) && o.tools.length === 0)) {
            if (!sampler.capabilities.tools) throw fail('tools_unavailable', 'This host\'s model cannot run page tools');
            try { tools = validateToolSpecs(o.tools); } catch (error) { if (error instanceof SampleFailure) throw fail(error.code, error.message); throw error; }
          }
          let images: SamplerImage[] = [];
          if (o.images !== undefined && !(Array.isArray(o.images) && o.images.length === 0)) {
            if (ctx.config.images !== true || !sampler.capabilities.images) throw fail('images_unavailable', 'This artifact does not declare sample.images, or this host cannot send images');
            images = readImages(o.images);
          }

          // Budget: a rate, then a bounded queue. A flood is refused, never queued without limit.
          const key = `${ctx.artifactId}:${principal.id}`;
          const viewer = viewerOf(key, nowMs);
          if (!viewer.bucket.take(nowMs)) throw fail('rate_limited', 'Too many calls too quickly; let the viewer retry later', { retryAfterMs: 5_000 });
          if (viewer.running >= concurrent && viewer.queue.length >= queued) throw fail('rate_limited', 'Too many calls are already running or waiting for this viewer');

          const run: Run = {
            id: `run${(++ids).toString(36)}${Math.random().toString(36).slice(2, 10)}`,
            artifactId: ctx.artifactId,
            owner: principal.id,
            items: [], seq: 0, finished: false, waiters: new Set(), controller: new AbortController(), tools: new Map(), watchdog: undefined, release: undefined,
          };
          runs.set(run.id, run);
          arm(run);

          const execute = async (): Promise<void> => {
            viewer.running += 1;
            run.release = () => {
              viewer.running -= 1;
              run.release = undefined;
              viewer.queue.shift()?.();
            };
            if (run.finished) return run.release();
            try {
              const result = await sampler.complete(messages, {
                modelTier: tier as ModelTier,
                ...(typeof o.model === 'string' ? { model: o.model } : {}),
                ...(o.effort === undefined ? {} : { effort: o.effort as SampleEffort }),
                ...(o.json === true ? { json: true } : {}),
                ...(tools.length > 0 ? { tools } : {}),
                ...(images.length > 0 ? { images } : {}),
                signal: run.controller.signal,
                onText: ({ text }) => { if (!run.finished) push(run, { type: 'text', text }); },
                ...(tools.length > 0
                  ? {
                      runTool: (call, signal) =>
                        new Promise((resolve, reject) => {
                          if (run.finished || signal.aborted) return reject(new SampleFailure('cancelled', 'The call ended'));
                          const t = timer(() => { run.tools.delete(call.id); resolve({ content: 'Error: the page did not answer in time', isError: true }); }, TOOL_TIMEOUT_MS + 10_000);
                          run.tools.set(call.id, { resolve, reject, timer: t });
                          push(run, { type: 'tool_call', id: call.id, name: call.name, input: call.input });
                        }),
                    }
                  : {}),
              });
              finish(run, { type: 'done', text: result.text, truncated: result.truncated, modelTierApplied: result.modelTierApplied, ...(result.modelApplied ? { modelApplied: result.modelApplied } : {}) });
            } catch (error) {
              const partial = (() => { const t = [...run.items].reverse().find((i) => i.type === 'text'); return t && t.type === 'text' ? t.text : undefined; })();
              if (error instanceof SampleFailure) {
                const text = error.code === 'refused' ? undefined : (error.text ?? partial);
                finish(run, { type: 'error', code: error.code, message: error.message, ...(text ? { text } : {}) });
              } else {
                // Anything unrecognised is the service's failure, and its message may carry detail a page should not see.
                finish(run, { type: 'error', code: 'upstream_error', message: 'The model service failed', ...(partial ? { text: partial } : {}) });
              }
            } finally {
              run.release?.();
            }
          };
          if (viewer.running < concurrent) void execute();
          else viewer.queue.push(() => void execute());
          return { run: run.id };
        }

        case 'poll': {
          const run = owned(ctx, args);
          const after = typeof args.after === 'number' && args.after >= 0 ? args.after : 0;
          const waitMs = typeof args.waitMs === 'number' && args.waitMs > 0 ? Math.min(args.waitMs, 25_000) : 0;
          arm(run);
          run.items = run.items.filter((i) => i.seq > after || i.type === 'text' || i.type === 'done' || i.type === 'error');
          const fresh = () => run.items.filter((i) => i.seq > after);
          if (fresh().length === 0 && waitMs > 0 && !run.finished) {
            await new Promise<void>((resolve) => {
              const done = () => { clearTimeout(t); run.waiters.delete(done); resolve(); };
              const t = setTimeout(done, waitMs);
              run.waiters.add(done);
            });
          }
          arm(run);
          const items = fresh();
          return { cursor: items.length > 0 ? (items[items.length - 1] as Item).seq : after, items, done: run.finished && items.some((i) => i.type === 'done' || i.type === 'error') };
        }

        case 'toolResult': {
          const run = owned(ctx, args);
          const id = typeof args.id === 'string' ? args.id : '';
          const wait = run.tools.get(id);
          if (!wait) throw invalid('No tool call is waiting under that id');
          run.tools.delete(id);
          clearTimeout(wait.timer);
          const content = typeof args.content === 'string' ? args.content : JSON.stringify(args.content ?? null);
          wait.resolve({ content: content.slice(0, MAX_TOOL_RESULT_BYTES), isError: args.isError === true });
          return null;
        }

        case 'cancel': {
          const run = runs.get(typeof args.run === 'string' ? args.run : '');
          if (run && run.artifactId === ctx.artifactId && run.owner === principal.id && !run.finished) {
            run.controller.abort();
            finish(run, { type: 'error', code: 'cancelled', message: 'The call was cancelled' });
          }
          return null;
        }

        default:
          throw invalid(`sample has no operation "${op}"`);
      }
    },
  };
}
