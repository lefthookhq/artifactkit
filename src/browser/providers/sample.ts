/**
 * `sample` in the chrome: consent, caching and the relay to the server's run.
 *
 * What lives here and not in the page: the first call in a view asks the viewer (`consent`), a "no" is
 * final for the view, and answers are cached per viewer, per artifact, per browser, in this provider's
 * memory (so closing the view or signing out, which discards the provider, clears it). The page cannot
 * read or write the cache or skip the question.
 *
 * `subscribe` returns its stop function at once and does the real work in the background, because the
 * consent dialog and a queued run can take longer than the page's 10 s wait for the subscription to be
 * confirmed; every failure arrives through the sink as an error event instead.
 *
 * Cache semantics follow the contract: on by default for five minutes, keyed on the verb, every turn,
 * the tier, the model, the effort and the images' bytes; `cache: false` stores and shares nothing;
 * `{gcTime, refresh}` tunes it; a call with tools is never stored; only successes are stored, and a
 * `json` reply that does not parse or was cut short is not (so "Try again" really asks again). An
 * identical call made while the first is running shares its answer as it streams.
 *
 * Not modelled: downsizing images (pass `prepareImage` for a canvas resize); the default validates the
 * type and size and sends the bytes as they are.
 */

import { IMAGE_LIMITS, IMAGE_MEDIA_TYPES, SampleFailure, parseSampleJson, type SampleCachePolicy } from '../../domain/sample/sample.ts';
import type { CapabilityProvider, SubscriptionSink } from '../host.ts';
import { readFailure, relayed } from './cap-failure.ts';

export interface PreparedImage { readonly mediaType: string; readonly data: string }

export interface SampleProviderOptions {
  /** Ask the viewer whether this artifact may use the model. Resolve true to allow. Asked once per view. */
  readonly consent: () => Promise<boolean>;
  readonly now?: () => number;
  /** How long the server may hold one poll. Default 20 s. */
  readonly pollWaitMs?: number;
  readonly prepareImage?: (blob: Blob) => Promise<PreparedImage>;
}

interface Done { type: 'done'; text: string; truncated: boolean; modelTierApplied: string; modelApplied?: string }
interface Stored { done: Done; storedAt: number; gcTimeMs: number }
interface Flight { sinks: Set<SubscriptionSink>; text: string; cancel(): void }

const toBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

const defaultPrepare = async (blob: Blob): Promise<PreparedImage> => {
  if (!(IMAGE_MEDIA_TYPES as readonly string[]).includes(blob.type)) throw new SampleFailure('image_rejected', `${blob.type || 'an unknown type'} is not accepted; JPEG, PNG, WebP and GIF are`);
  if (blob.size > IMAGE_LIMITS.maxInputBytes) throw new SampleFailure('image_rejected', `An image is over ${IMAGE_LIMITS.maxInputBytes} bytes`);
  return { mediaType: blob.type, data: toBase64(new Uint8Array(await blob.arrayBuffer())) };
};

async function digest(parts: readonly string[]): Promise<string> {
  const text = parts.join('\u0000');
  if (globalThis.crypto?.subtle) {
    const hash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return text;
}

export function createSampleProvider(inner: CapabilityProvider, options: SampleProviderOptions): CapabilityProvider {
  const now = options.now ?? (() => Date.now());
  const pollWaitMs = options.pollWaitMs ?? 20_000;
  const prepare = options.prepareImage ?? defaultPrepare;
  const stored = new Map<string, Stored>();
  const flights = new Map<string, Flight>();
  let decision: Promise<boolean> | undefined;

  const allowed = (): Promise<boolean> => (decision ??= options.consent().catch(() => false));

  /** Run one model call on the server and report to `emit`. Resolves when the run ends; honours `stopped`. */
  async function runOnServer(
    messages: unknown,
    o: Record<string, unknown>,
    emit: (event: Record<string, unknown>) => void,
    control: { stopped: () => boolean; onRun: (id: string) => void },
  ): Promise<void> {
    const start = (await inner.call('start', { messages, options: o })) as { run: string };
    control.onRun(start.run);
    if (control.stopped()) return void inner.call('cancel', { run: start.run }).catch(() => undefined);
    emit({ type: 'started', run: start.run });
    let cursor = 0;
    for (;;) {
      if (control.stopped()) return;
      const poll = (await inner.call('poll', { run: start.run, after: cursor, waitMs: pollWaitMs })) as { cursor: number; items: Record<string, unknown>[]; done: boolean };
      cursor = poll.cursor;
      for (const item of poll.items) {
        if (item.type === 'error') throw relayed({ code: String(item.code), message: String(item.message), ...(typeof item.text === 'string' ? { text: item.text } : {}) });
        emit(item);
        if (item.type === 'done') return;
      }
    }
  }

  return {
    async call(op, args) {
      if (op === 'toolResult' || op === 'limits') {
        try {
          return await inner.call(op, args);
        } catch (error) {
          const f = readFailure(error);
          throw relayed({ code: f.code === 'forbidden' ? 'not_declared' : f.code, message: f.message });
        }
      }
      throw relayed({ code: 'capability_removed', message: `sample has no operation "${op}"` });
    },

    subscribe(op, args, sink) {
      if (op !== 'run') throw relayed({ code: 'capability_removed', message: `sample has no stream "${op}"` });
      let stopped = false;
      let runId: string | undefined;
      let myFlight: Flight | undefined;

      const cleanup = () => {
        stopped = true;
        if (myFlight) {
          myFlight.sinks.delete(sink);
          if (myFlight.sinks.size === 0) myFlight.cancel();
        } else if (runId) void inner.call('cancel', { run: runId }).catch(() => undefined);
      };

      void (async () => {
        const verb = args.verb === 'json' ? 'json' : 'sample';
        const o = (args.options ?? {}) as Record<string, unknown>;
        const policy = o.cache as SampleCachePolicy;
        const hasTools = Array.isArray(o.tools) && o.tools.length > 0;
        try {
          if (!(await allowed())) throw relayed({ code: 'not_granted', message: 'The viewer has not allowed this artifact to use the model' });
          if (stopped) return;

          const blobs = Array.isArray(o.images) ? (o.images as Blob[]) : [];
          const images: PreparedImage[] = [];
          for (const blob of blobs) images.push(await prepare(blob));
          if (stopped) return;

          const { cache: _policy, images: _blobs, ...rest } = o;
          const wire: Record<string, unknown> = { ...rest, ...(images.length > 0 ? { images } : {}) };

          const cacheable = policy?.enabled === true && !hasTools;
          const key = cacheable
            ? await digest([verb, JSON.stringify(args.messages), String(o.modelTier ?? ''), String(o.model ?? ''), String(o.effort ?? ''), ...images.map((i) => `${i.mediaType}:${i.data}`)])
            : undefined;
          if (stopped) return;

          if (key && !policy.refresh) {
            const hit = stored.get(key);
            if (hit && now() - hit.storedAt < Math.min(hit.gcTimeMs, policy.gcTimeMs)) {
              sink.data({ type: 'text', text: hit.done.text });
              sink.data(hit.done);
              sink.end();
              return;
            }
            const flight = flights.get(key);
            if (flight) {
              myFlight = flight;
              flight.sinks.add(sink);
              if (flight.text !== '') sink.data({ type: 'text', text: flight.text });
              return;
            }
          }

          const flight: Flight = { sinks: new Set([sink]), text: '', cancel: () => { if (runId) void inner.call('cancel', { run: runId }).catch(() => undefined); flightStop = true; } };
          let flightStop = false;
          if (key) {
            myFlight = flight;
            flights.set(key, flight);
          }
          const broadcast = (event: Record<string, unknown>) => {
            if (event.type === 'text' && typeof event.text === 'string') flight.text = event.text;
            for (const s of flight.sinks) s.data(event);
          };
          try {
            await runOnServer(args.messages, wire, (event) => {
              if (event.type === 'done' && key) {
                const done = event as unknown as Done;
                const keep = verb === 'sample' || (!done.truncated && parseSampleJson(done.text).ok);
                if (keep) stored.set(key, { done, storedAt: now(), gcTimeMs: policy.gcTimeMs });
              }
              broadcast(event);
            }, { stopped: () => stopped && (flightStop || !key), onRun: (id) => { runId = id; } });
            // The host keeps a slot per open subscription (64 per view) until it is ended or errored, so a
            // finished run ends every sink it served, joiners included. The page resolved on `done`.
            for (const s of flight.sinks) s.end();
          } catch (error) {
            const f = readFailure(error);
            const code = f.code === 'forbidden' ? 'not_declared' : f.code === 'resource_exhausted' ? 'rate_limited' : f.code;
            for (const s of flight.sinks) s.error({ code, message: f.message, detail: { ...(f.text ? { text: f.text } : {}) } });
          } finally {
            if (key && flights.get(key) === flight) flights.delete(key);
          }
        } catch (error) {
          if (stopped) return;
          const f = readFailure(error);
          const code = error instanceof SampleFailure ? error.code : f.code === 'forbidden' ? 'not_declared' : f.code;
          sink.error({ code, message: f.message, detail: { ...(f.text ? { text: f.text } : {}) } });
        }
      })();

      return cleanup;
    },
  };
}
