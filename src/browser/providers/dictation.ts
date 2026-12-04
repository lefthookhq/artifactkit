/**
 * `dictation` in the chrome and nowhere else (ADR 0007 §7): the chrome holds the microphone and the
 * recognizer, and hands the page words, never sound.
 *
 * The recognizer is injected. `webSpeechRecognizer()` wraps the browser's Web Speech API where it
 * exists (Chromium; a Safari or Firefox chrome gets `null`, so `available` answers false and the page's
 * `use("dictation")` resolves null). A host with its own speech service passes a `Recognizer` instead.
 * Be clear about what the default does: Chromium's Web Speech sends audio to the browser vendor's
 * speech service, not to Anthropic's or to this host, and the first start asks the viewer first.
 *
 * Who is offered it is the server's decision (members only: not guests, not anonymous visitors; see
 * the registry's `requiresMember`), so the viewer outside the organization never reaches this provider.
 *
 * The state machine (idle, starting, listening, finishing) and the end reasons are the contract's. The
 * chrome's own Stop control calls `viewerStop()`; hiding the view ends a session with `hidden`; one
 * session lasts at most 60 minutes.
 */

import type { CapabilityProvider, SubscriptionSink } from '../host.ts';
import { relayed } from './cap-failure.ts';

export type DictationState = 'idle' | 'starting' | 'listening' | 'finishing';
export type DictationEndReason = 'stopped' | 'viewer_stopped' | 'hidden' | 'time_limit' | 'not_granted' | 'dismissed' | 'unavailable' | 'rate_limited' | 'upstream_error';

export interface RecognizerHandlers {
  /** Words will arrive. */
  listening(): void;
  /** The live guess for the phrase being spoken; "" once it settled. */
  partial(text: string): void;
  /** One settled piece, in order. The provider adds the joining space. */
  final(text: string): void;
  /** Recognition ended. `reason` is why, from the recognizer's side. */
  ended(reason: DictationEndReason): void;
}

export interface Recognizer {
  start(options: { language?: string }, handlers: RecognizerHandlers): void;
  /** Finish: deliver the last words, then `ended`. */
  stop(): void;
  /** Drop everything now. */
  abort(): void;
}

export interface DictationProviderOptions {
  /** A recognizer for this session, or null where none is offered. */
  readonly recognizer: () => Recognizer | null;
  /** Ask the viewer. Resolve true to allow, false when they said no, 'dismissed' when they closed the question. */
  readonly consent: () => Promise<boolean | 'dismissed'>;
  /** Show the chrome's own "Listening" control with a Stop button; called with false when listening ends. */
  readonly onListening?: (listening: boolean, stop: () => void) => void;
  readonly visibility?: { hidden(): boolean; onChange(fn: () => void): () => void };
  /** One session's ceiling. Default 60 minutes. */
  readonly timeLimitMs?: number;
}

export interface DictationProvider extends CapabilityProvider {
  /** The viewer pressed the chrome's Stop. */
  viewerStop(): void;
}

const defaultVisibility = () => ({
  hidden: () => typeof document !== 'undefined' && document.hidden === true,
  onChange: (fn: () => void) => {
    if (typeof document === 'undefined') return () => undefined;
    document.addEventListener('visibilitychange', fn);
    return () => document.removeEventListener('visibilitychange', fn);
  },
});

interface SpeechRecognitionLike {
  lang: string; continuous: boolean; interimResults: boolean;
  start(): void; stop(): void; abort(): void;
  onstart: (() => void) | null; onend: (() => void) | null; onerror: ((e: { error?: string }) => void) | null;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
}

/** A recognizer over the Web Speech API, or a factory that returns null where the API is absent. */
export function webSpeechRecognizer(scope: object = globalThis): () => Recognizer | null {
  const ctor = (scope as { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike });
  const Impl = ctor.SpeechRecognition ?? ctor.webkitSpeechRecognition;
  if (!Impl) return () => null;
  return () => {
    let rec: SpeechRecognitionLike | null = null;
    let wantStop = false;
    let ended = false;
    return {
      start(options, h) {
        rec = new Impl();
        rec.continuous = true;
        rec.interimResults = true;
        if (options.language) rec.lang = options.language;
        rec.onstart = () => h.listening();
        rec.onresult = (e) => {
          let interim = '';
          for (let i = e.resultIndex; i < e.results.length; i++) {
            const r = e.results[i];
            const text = r?.[0]?.transcript ?? '';
            if (r?.isFinal) h.final(text);
            else interim += text;
          }
          h.partial(interim);
        };
        rec.onerror = (e) => {
          ended = true;
          const code = e.error ?? '';
          h.ended(code === 'not-allowed' || code === 'service-not-allowed' ? 'not_granted' : code === 'aborted' ? (wantStop ? 'stopped' : 'viewer_stopped') : code === 'no-speech' ? 'stopped' : 'upstream_error');
        };
        rec.onend = () => { if (!ended) { ended = true; h.ended(wantStop ? 'stopped' : 'viewer_stopped'); } };
        rec.start();
      },
      stop() { wantStop = true; rec?.stop(); },
      abort() { wantStop = true; rec?.abort(); },
    };
  };
}

export function createDictationProvider(options: DictationProviderOptions): DictationProvider {
  const visibility = options.visibility ?? defaultVisibility();
  const limit = options.timeLimitMs ?? 3_600_000;
  let sink: SubscriptionSink | undefined;
  let state: DictationState = 'idle';
  let recognizer: Recognizer | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let offVisibility: (() => void) | undefined;
  let requested: DictationEndReason | undefined;
  let spoke = false;
  let lastFinal = '';
  let session = 0;
  /** The viewer's answer stands for this view; a closed question (dismissed) is not an answer and is asked again. */
  let decided: boolean | undefined;

  const emit = (event: Record<string, unknown>) => sink?.data(event);
  const set = (next: DictationState, reason?: DictationEndReason) => {
    state = next;
    emit({ type: 'state', state: next, ...(reason ? { reason } : {}) });
  };

  const end = (reason: DictationEndReason, id: number) => {
    if (id !== session || state === 'idle') return;
    if (timer) clearTimeout(timer);
    offVisibility?.();
    timer = undefined;
    offVisibility = undefined;
    recognizer = null;
    options.onListening?.(false, () => undefined);
    emit({ type: 'partial', text: '' });
    set('idle', requested ?? reason);
    requested = undefined;
  };

  const finish = (reason: DictationEndReason) => {
    if (state === 'idle' || state === 'finishing') return;
    requested = reason;
    const wasListening = state === 'listening';
    set('finishing');
    if (!recognizer || !wasListening) {
      // Still asking or opening: nothing to flush.
      recognizer?.abort();
      end(reason, session);
      emit({ type: 'start_failed', code: 'stopped', message: 'Dictation was stopped before it was listening' });
    } else recognizer.stop();
  };

  const begin = async (language: string | undefined, id: number) => {
    const failStart = (code: string, message: string, reason: DictationEndReason) => {
      emit({ type: 'start_failed', code, message });
      end(reason, id);
    };
    const choice = decided ?? (await options.consent().catch(() => false));
    if (choice === true || choice === false) decided = choice;
    if (id !== session || state !== 'starting') return;
    if (choice !== true) return failStart(choice === 'dismissed' ? 'dismissed' : 'not_granted', 'The viewer did not allow dictation', choice === 'dismissed' ? 'dismissed' : 'not_granted');
    const r = options.recognizer();
    if (!r) return failStart('unavailable', 'This browser has no speech recognizer', 'unavailable');
    recognizer = r;
    try {
      r.start(language ? { language } : {}, {
        listening: () => {
          if (id !== session || state !== 'starting') return;
          set('listening');
          options.onListening?.(true, () => finish('viewer_stopped'));
          timer = setTimeout(() => { requested = 'time_limit'; r.stop(); }, limit);
          (timer as { unref?: () => void }).unref?.();
          offVisibility = visibility.onChange(() => { if (visibility.hidden() && state === 'listening') { requested = 'hidden'; r.abort(); end('hidden', id); } });
          emit({ type: 'started' });
        },
        partial: (text) => { if (id === session && state === 'listening') emit({ type: 'partial', text }); },
        final: (text) => {
          if (id !== session || (state !== 'listening' && state !== 'finishing')) return;
          const piece = text.trim() === '' ? '' : (spoke && !/^\s/.test(text) && !/\s$/.test(lastFinal) ? ' ' : '') + text;
          if (piece === '') return;
          spoke = true;
          lastFinal = piece;
          emit({ type: 'partial', text: '' });
          emit({ type: 'final', text: piece });
        },
        ended: (why) => {
          if (id !== session) return;
          if (state === 'starting') return failStart(why === 'not_granted' ? 'not_granted' : 'upstream_error', 'The microphone or the speech service could not start', why === 'not_granted' ? 'not_granted' : 'upstream_error');
          end(why, id);
        },
      });
    } catch {
      failStart('upstream_error', 'The recognizer failed to start', 'upstream_error');
    }
  };

  return {
    viewerStop: () => finish('viewer_stopped'),

    async call(op, args) {
      switch (op) {
        case 'available':
          return options.recognizer() !== null;
        case 'start': {
          if (options.recognizer() === null) throw relayed({ code: 'unavailable', message: 'Dictation is not available in this view' });
          if (state === 'listening') { emit({ type: 'started' }); return null; }
          if (state !== 'idle') return null;
          session += 1;
          requested = undefined;
          set('starting');
          // The language goes to the speech service; only a BCP 47 tag-shaped string is passed on.
          void begin(typeof args.language === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(args.language) ? args.language : undefined, session);
          return null;
        }
        case 'stop':
          if (state === 'starting' || state === 'listening') finish('stopped');
          return null;
        default:
          throw relayed({ code: 'capability_removed', message: `dictation has no operation "${op}"` });
      }
    },

    subscribe(op, _args, s) {
      if (op !== 'events') throw relayed({ code: 'capability_removed', message: `dictation has no stream "${op}"` });
      sink = s;
      return () => {
        if (sink === s) sink = undefined;
        finish('stopped');
      };
    },
  };
}
